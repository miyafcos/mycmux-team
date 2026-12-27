use crate::window_registry::WindowFragment;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

/// Identifies one accepted layout of one document in a native window.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PlacementRef {
    pub generation: Uuid,
    pub revision: Uuid,
}

#[derive(Clone, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Place {
    pub workspace_id: String,
    pub pane_id: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Tab {
    pub id: String,
    pub session_id: String,
    pub place: Place,
    pub kind: Option<String>,
    pub declared: bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct Pane {
    pub name: String,
    pub cwd: Option<String>,
    pub tabs: Vec<Tab>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RecoveryTab {
    pub place: Place,
    pub workspace_name: String,
    pub pane_index: usize,
    pub tab_index: usize,
    pub reopen_id: Option<Uuid>,
    pub tab: Value,
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct Layout {
    panes: BTreeMap<Place, Pane>,
    recovery: BTreeMap<String, RecoveryTab>,
}

impl Layout {
    fn from_fragment(fragment: &WindowFragment) -> Option<Self> {
        let mut panes = BTreeMap::new();
        let mut workspaces = BTreeSet::new();
        let mut tabs = BTreeSet::new();
        let mut recovery = BTreeMap::new();
        for workspace in &fragment.workspaces {
            let id = id(workspace, "id")?;
            if !workspaces.insert(id) {
                return None;
            }
            let name = workspace["name"].as_str().unwrap_or_default();
            let rows = workspace["panes"].as_array()?;
            for (pane_index, pane) in rows.iter().enumerate() {
                let place = Place { workspace_id: id.into(), pane_id: self::id(pane, "pane_id")?.into() };
                let mut contents = Vec::new();
                let rows = pane["tabs"].as_array()?;
                for (tab_index, tab) in rows.iter().enumerate() {
                    let tab_id = self::id(tab, "tab_id")?;
                    if !tabs.insert(tab_id) {
                        return None;
                    }
                    contents.push(Tab {
                        id: tab_id.into(),
                        session_id: self::id(tab, "session_id")?.into(),
                        place: place.clone(),
                        kind: tab["type"].as_str().map(str::to_owned),
                        declared: tab["lifecycle"] == "declared",
                    });
                    if tab["ephemeral"] != true && tab["lifecycle"] != "declared"
                        && matches!(tab["type"].as_str(), None | Some("terminal"))
                    {
                        let mut fields = serde_json::Map::new();
                        for key in [
                            "tab_id", "session_id", "agent_id", "cwd", "agent_kind", "agent_session_id",
                            "agent_account_id", "claude_session_id", "label", "label_source", "display_name",
                        ] {
                            if let Some(value) = tab[key].as_str() {
                                fields.insert(key.into(), Value::String(value.into()));
                            }
                        }
                        if !fields.contains_key("cwd") {
                            if let Some(cwd) = pane["cwd"].as_str() {
                                fields.insert("cwd".into(), Value::String(cwd.into()));
                            }
                        }
                        recovery.insert(tab_id.into(), RecoveryTab {
                            place: place.clone(), workspace_name: name.into(), pane_index, tab_index, reopen_id: None,
                            tab: Value::Object(fields),
                        });
                    }
                }
                if panes.insert(place, Pane {
                    name: name.into(),
                    cwd: pane["cwd"].as_str().map(str::to_owned),
                    tabs: contents,
                }).is_some() {
                    return None;
                }
            }
        }
        Some(Self { panes, recovery })
    }

    /// Whether both put the same tabs, running the same agent sessions, in the same places. A revision stands for
    /// that much: a tab that was only renamed, or whose folder changed, does not make another layout. Tabs name
    /// themselves all day, and each new revision ends the starts and the subscriptions that hold the one before.
    fn same_places(&self, other: &Self) -> bool {
        const LOOKS: [&str; 4] = ["cwd", "label", "label_source", "display_name"];
        let row = |row: &RecoveryTab| {
            let mut tab = row.tab.clone();
            if let Some(fields) = tab.as_object_mut() {
                fields.retain(|key, _| !LOOKS.contains(&key.as_str()));
            }
            (row.place.clone(), row.pane_index, row.tab_index, tab)
        };
        self.panes.len() == other.panes.len() && self.recovery.len() == other.recovery.len()
            && self.panes.iter().zip(&other.panes).all(|(a, b)| a.0 == b.0 && a.1.tabs == b.1.tabs)
            && self.recovery.iter().zip(&other.recovery).all(|(a, b)| a.0 == b.0 && row(a.1) == row(b.1))
    }
}

/// How many earlier revisions of one document a start may still come from.
const EARLIER_REVISIONS: usize = 256;

fn id<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value[key].as_str().filter(|id| !id.is_empty() && id.len() <= 256 && !id.contains('\0'))
}

struct Publisher {
    instance: String,
    document: u64,
    revision: Uuid,
    layout: Option<Layout>,
    /// The revisions this one took the place of, newest last, with no gap: a reload, a move or an opening
    /// window starts the list again.
    earlier: Vec<Uuid>,
}

struct Moving {
    source: String,
    receiver: String,
    workspaces: Vec<String>,
    committed: bool,
    accepted: bool,
    received: bool,
}

#[derive(Default)]
pub(super) struct Placements {
    publishers: BTreeMap<String, Publisher>,
    workspace_owners: BTreeMap<String, String>,
    moving: BTreeMap<String, Moving>,
    recovering: BTreeMap<Uuid, String>,
}

impl Placements {
    pub(super) fn begin_move(&mut self, id: &str, source: &str, receiver: &str, ids: Vec<String>) {
        self.invalidate(source);
        self.invalidate(receiver);
        self.moving.insert(id.into(), Moving {
            source: source.into(), receiver: receiver.into(), workspaces: ids,
            committed: false, accepted: false, received: false,
        });
    }

    pub(super) fn advance_move(&mut self, id: &str, phase: super::WireMovePhase) {
        use super::WireMovePhase::*;
        let Some(moving) = self.moving.get_mut(id) else { return; };
        match phase {
            Committed => {
                moving.committed = true;
                for workspace in &moving.workspaces {
                    self.workspace_owners.insert(workspace.clone(), moving.receiver.clone());
                }
            }
            Received => {
                moving.received = true;
                if moving.accepted { self.moving.remove(id); }
            }
            RolledBack => {
                let moving = self.moving.remove(id).unwrap();
                self.invalidate(&moving.source);
                self.invalidate(&moving.receiver);
                for workspace in moving.workspaces {
                    self.workspace_owners.insert(workspace, moving.source.clone());
                }
            }
        }
    }

    /// A terminal recovery spans a layout save. Only one window may insert it.
    pub(super) fn claim_recovery(&mut self, label: &str, tab: Uuid) -> Result<(), &'static str> {
        let id = tab.to_string();
        if self.recovering.get(&tab).is_some_and(|owner| owner != label)
            || self.publishers.iter().any(|(owner, publisher)| owner != label
                && publisher.layout.as_ref().is_some_and(|layout| layout.recovery.contains_key(&id)))
        {
            return Err("trial_recovery_busy");
        }
        self.recovering.insert(tab, label.into());
        Ok(())
    }

    pub(super) fn owns_recovery(&self, label: &str, tab: Uuid) -> bool {
        self.recovering.get(&tab).is_some_and(|owner| owner == label)
    }

    pub(super) fn release_recovery(&mut self, label: &str, tab: Uuid) {
        if self.owns_recovery(label, tab) { self.recovering.remove(&tab); }
    }

    pub(super) fn destroyed(&mut self, label: &str) {
        self.recovering.retain(|_, owner| owner != label);
        let related: Vec<_> = self.moving.iter()
            .filter(|(_, move_)| move_.source == label || move_.receiver == label)
            .map(|(id, _)| id.clone()).collect();
        for id in related {
            let moving = self.moving.remove(&id).unwrap();
            self.invalidate(&moving.source);
            self.invalidate(&moving.receiver);
        }
        self.workspace_owners.retain(|_, owner| owner != label);
        self.invalidate(label);
    }

    fn moving_window(&self, label: &str) -> bool {
        self.moving.values().any(|move_| move_.source == label || move_.receiver == label)
    }

    pub(super) fn can_accept(&self, fragment: &WindowFragment, layout: &WindowFragment) -> bool {
        if fragment.pending || layout.pending || fragment.window_label != layout.window_label { return false; }
        let (Some(saved), Some(live)) = (Layout::from_fragment(fragment), Layout::from_fragment(layout)) else { return false; };
        if !saved.panes.iter().all(|(place, pane)| {
            live.panes.get(place).is_some_and(|all| pane.tabs.iter().all(|tab| all.tabs.contains(tab)))
        }) {
            return false;
        }
        layout.workspaces.iter().all(|workspace| {
            id(workspace, "id").is_some_and(|id|
                self.workspace_owners.get(id).is_none_or(|owner| owner == &layout.window_label))
        })
    }

    pub(super) fn invalidate(&mut self, label: &str) {
        self.publishers.remove(label);
    }

    /// Called under the same turn as the real registry mutation. Opening,
    /// rejected publications and readiness messages do not become layouts.
    pub(super) fn accept(&mut self, fragment: &WindowFragment, instance: &str, document: u64) {
        let label = fragment.window_label.as_str();
        let layout = (!fragment.pending).then(|| Layout::from_fragment(fragment)).flatten();
        let publisher = self.publishers.entry(label.into()).or_insert_with(|| Publisher {
            instance: instance.into(),
            document,
            revision: Uuid::new_v4(),
            layout: None,
            earlier: Vec::new(),
        });
        let same_document = publisher.instance == instance && publisher.document == document;
        match (&mut publisher.layout, layout) {
            (Some(held), Some(layout)) if same_document => {
                if !held.same_places(&layout) {
                    publisher.earlier.push(std::mem::replace(&mut publisher.revision, Uuid::new_v4()));
                    let extra = publisher.earlier.len().saturating_sub(EARLIER_REVISIONS);
                    publisher.earlier.drain(..extra);
                }
                *held = layout;
            }
            (None, None) if same_document => {}
            (_, layout) => {
                *publisher = Publisher {
                    instance: instance.into(),
                    document,
                    revision: Uuid::new_v4(),
                    layout,
                    earlier: Vec::new(),
                };
            }
        }
        // Every displaced owner loses its old proof before callers can see
        // the destination's accepted revision.
        let new_workspaces: BTreeSet<_> = fragment.workspaces.iter()
            .filter_map(|row| id(row, "id")).collect();
        self.workspace_owners.retain(|workspace, owner| owner != label
            || new_workspaces.contains(workspace.as_str())
            || self.moving.values().any(|row| row.committed && row.receiver == label && row.workspaces.contains(workspace)));
        self.moving.retain(|_, row| {
            if row.receiver == label && row.committed &&
                row.workspaces.iter().all(|id| new_workspaces.contains(id.as_str()))
            {
                row.accepted = true;
            }
            !(row.accepted && row.received)
        });
        for workspace in new_workspaces {
            if let Some(prior) = self.workspace_owners.insert(workspace.into(), label.into()) {
                if prior != label {
                    self.invalidate(&prior);
                }
            }
        }
    }

    pub(super) fn transfer(&mut self, source: &str, destination: &str, ids: &[String]) {
        if ids.is_empty() {
            return;
        }
        self.invalidate(source);
        self.invalidate(destination);
        for id in ids {
            self.workspace_owners.insert(id.clone(), destination.into());
        }
    }

    fn accepted(&self, label: &str, instance: &str, document: u64) -> Option<&Publisher> {
        if self.moving_window(label) { return None; }
        self.publishers.get(label).filter(|record| record.instance == instance
            && record.document == document && record.layout.is_some())
    }

    pub(super) fn reference(&self, label: &str, instance: &str, document: u64, generation: Uuid) -> Option<PlacementRef> {
        let publisher = self.accepted(label, instance, document)?;
        Some(PlacementRef { generation, revision: publisher.revision })
    }

    pub(super) fn tabs(&self, label: &str, reference: PlacementRef) -> Option<Vec<Tab>> {
        let publisher = self.publishers.get(label).filter(|record| record.revision == reference.revision)?;
        let layout = publisher.layout.as_ref()?;
        Some(layout.panes.iter()
            .filter(|(place, _)| self.workspace_owners.get(&place.workspace_id).is_some_and(|owner| owner == label))
            .flat_map(|(_, pane)| pane.tabs.iter().cloned()).collect())
    }

    pub(super) fn recovery(&self, label: &str, reference: PlacementRef, tab: &Tab) -> Option<&RecoveryTab> {
        let publisher = self.publishers.get(label).filter(|publisher| publisher.revision == reference.revision)?;
        publisher.layout.as_ref()?.recovery.get(&tab.id).filter(|row| row.place == tab.place)
    }

    pub(super) fn pane(&self, label: &str, reference: PlacementRef, place: &Place) -> Option<&Pane> {
        if !self.workspace_owners.get(&place.workspace_id).is_some_and(|owner| owner == label) {
            return None;
        }
        let publisher = self.publishers.get(label).filter(|record| record.revision == reference.revision)?;
        publisher.layout.as_ref()?.panes.get(place)
    }

    /// The layout that `reference` names now, when `place` is still in it: `reference` itself, or the revision that
    /// followed it in the same document. A start takes seconds, and the window's other tabs change meanwhile.
    pub(super) fn follow(&self, label: &str, reference: PlacementRef, place: &Place) -> Option<PlacementRef> {
        if self.moving_window(label) { return None; }
        let publisher = self.publishers.get(label)?;
        if publisher.revision != reference.revision && !publisher.earlier.contains(&reference.revision) { return None; }
        let now = PlacementRef { generation: reference.generation, revision: publisher.revision };
        self.pane(label, now, place).map(|_| now)
    }

    pub(super) fn stop_window_revisions(&self) -> Option<BTreeMap<String, Uuid>> {
        if !self.moving.is_empty() { return None; }
        self.publishers.iter().map(|(label, publisher)| {
            publisher.layout.as_ref().map(|_| (label.clone(), publisher.revision))
        }).collect()
    }

    pub(super) fn stop_window(&self, place: &Place) -> Option<&str> {
        let window = self.workspace_owners.get(&place.workspace_id)?;
        let layout = self.publishers.get(window)?.layout.as_ref()?;
        layout.panes.contains_key(place).then_some(window.as_str())
    }

    pub(super) fn current(&self, label: &str, reference: PlacementRef) -> bool {
        !self.moving_window(label) && self.publishers.get(label).is_some_and(|publisher| {
            publisher.revision == reference.revision && publisher.layout.is_some()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn fragment(window: &str) -> WindowFragment {
        WindowFragment {
            window_label: window.into(),
            workspaces: vec![json!({"id": "workspace", "name": "Example",
                "panes":[{"pane_id":"pane","cwd":"/synthetic", "tabs":[
                    {"tab_id":"tab","session_id":"pty-legacy-tab","type":"terminal"}
                ]}]} )],
            ..Default::default()
        }
    }

    #[test]
    fn transferring_invalidates_old_layout_until_destination_accepts() {
        let generation = Uuid::new_v4();
        let mut layouts = Placements::default();
        layouts.accept(&fragment("main"), "", 1);
        let old = layouts.reference("main", "", 1, generation).unwrap();
        assert_eq!(layouts.tabs("main", old).unwrap()[0].session_id, "pty-legacy-tab");
        layouts.transfer("main", "mycmux-w1", &["workspace".into()]);
        assert!(!layouts.current("main", old));
        assert!(layouts.reference("mycmux-w1", "test-instance", 1, generation).is_none());
        layouts.accept(&fragment("mycmux-w1"), "test-instance", 1);
        let new = layouts.reference("mycmux-w1", "test-instance", 1, generation).unwrap();
        assert_ne!(old, new);
        assert_eq!(layouts.tabs("mycmux-w1", new).unwrap().len(), 1);
    }

    #[test]
    fn unchanged_heartbeat_keeps_revision_but_new_document_or_instance_does_not() {
        let mut layouts = Placements::default();
        let instance = "test-instance";
        let generation = Uuid::new_v4();
        let window = "mycmux-w1";
        layouts.accept(&fragment(window), instance, 1);
        let start = layouts.reference(window, instance, 1, generation).unwrap();
        layouts.accept(&fragment(window), instance, 1);
        assert!(layouts.current(window, start));
        layouts.invalidate(window);
        layouts.accept(&fragment(window), instance, 2);
        let reloaded = layouts.reference(window, instance, 2, generation).unwrap();
        assert_ne!(reloaded, start);
        layouts.invalidate(window);
        layouts.accept(&fragment(window), "successor", 1);
        assert!(!layouts.current(window, reloaded));
        assert!(layouts.reference(window, instance, 2, generation).is_none());
    }

    fn named(name: &str, folder: &str, session: &str, extra: Option<&str>) -> WindowFragment {
        let mut row = fragment("main");
        let mut tabs = vec![json!({"tab_id":"tab","session_id":"pty-legacy-tab","type":"terminal","cwd":folder,
            "display_name":name,"label":name,"label_source":"auto","agent_kind":"claude","agent_session_id":session})];
        tabs.extend(extra.map(|id| json!({"tab_id":id,"session_id":format!("pty-{id}"),"type":"terminal"})));
        row.workspaces[0]["panes"][0]["tabs"] = json!(tabs);
        row
    }

    #[test]
    fn a_new_name_or_folder_keeps_the_revision_and_is_still_read() {
        let mut layouts = Placements::default();
        layouts.accept(&named("before", "/a", "one", None), "", 1);
        let start = layouts.reference("main", "", 1, Uuid::new_v4()).unwrap();
        layouts.accept(&named("after", "/b", "one", None), "", 1);
        assert!(layouts.current("main", start));
        let tab = layouts.tabs("main", start).unwrap().remove(0);
        let row = layouts.recovery("main", start, &tab).unwrap();
        assert_eq!((&row.tab["display_name"], &row.tab["cwd"]), (&json!("after"), &json!("/b")));
        // Another agent session in the tab is another layout: a close or an account switch must look again.
        layouts.accept(&named("after", "/b", "two", None), "", 1);
        assert!(!layouts.current("main", start));
    }

    #[test]
    fn a_start_follows_its_window_only_while_the_document_and_the_place_last() {
        let place = Place { workspace_id: "workspace".into(), pane_id: "pane".into() };
        let mut layouts = Placements::default();
        layouts.accept(&named("a", "/a", "one", None), "", 1);
        let start = layouts.reference("main", "", 1, Uuid::new_v4()).unwrap();
        assert_eq!(layouts.follow("main", start, &place), Some(start));
        layouts.accept(&named("a", "/a", "two", Some("other")), "", 1);
        layouts.accept(&named("a", "/a", "three", Some("other")), "", 1);
        let now = layouts.reference("main", "", 1, start.generation).unwrap();
        assert!(!layouts.current("main", start));
        assert_eq!(layouts.follow("main", start, &place), Some(now));
        assert_eq!(layouts.follow("main", start, &Place { workspace_id: "workspace".into(), pane_id: "gone".into() }), None);
        assert_eq!(layouts.follow("mycmux-w1", start, &place), None);
        // A reload is another document: what the old page asked for is not carried into it.
        layouts.accept(&named("a", "/a", "three", None), "", 2);
        assert_eq!(layouts.follow("main", start, &place), None);
        // Neither is a window that a workspace is moving out of, nor what is left after the move.
        let start = layouts.reference("main", "", 2, start.generation).unwrap();
        layouts.transfer("main", "mycmux-w1", &["workspace".into()]);
        layouts.accept(&named("a", "/a", "three", None), "", 2);
        assert_eq!(layouts.follow("main", start, &place), None);
    }
}
