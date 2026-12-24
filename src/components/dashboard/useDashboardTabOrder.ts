import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { readDashboardParents } from "../../lib/groupingParents";
import type { PaneProject, ProjectRegistration } from "../../lib/paneIdentity";
import { useLauncherDirsStore } from "../../stores/launcherDirsStore";
import type { DashboardCardModel, DashboardDisplayState } from "./dashboardModel";
import {
  activitySections, orderSource, projectHierarchy, tabRole, type DashboardListMode,
  type OrderSection, type OrderSource, type TabHierarchy,
} from "./dashboardTabOrder";
import { dashboardStrings } from "./dashboardStrings";

const emptyRegistry: ProjectRegistration[] = [];

// A dashboard unmount loses the only remaining evidence from a closed
// middle parent. Carry just the promoted links in this window, never a
// complete hierarchy or a saved layout. Both endpoint sessions must match.
const promotions = new Map<string, {
  sessionId: string; workspaceId: string; parentId: string; parentSessionId: string; project: PaneProject;
}>();

function recallPromotions(source: OrderSource): TabHierarchy | undefined {
  if (!promotions.size) return;
  const tabs = new Map(source.tabs.map(tab => [tab.id, tab]));
  const prior: TabHierarchy = { sections: [], parents: new Map(), inherited: new Map(), promoted: new Set() };
  for (const [id, link] of promotions) {
    const tab = tabs.get(id);
    if (!tab || tab.workspaceId !== link.workspaceId || tab.sessionId !== link.sessionId
      || tabs.get(link.parentId)?.sessionId !== link.parentSessionId) continue;
    prior.parents.set(id, link.parentId);
    prior.inherited.set(id, link.project);
    prior.promoted.add(id);
  }
  return prior;
}

function rememberPromotions(source: OrderSource, hierarchy: TabHierarchy) {
  promotions.clear();
  if (!hierarchy.promoted.size) return;
  const tabs = new Map(source.tabs.map(tab => [tab.id, tab]));
  for (const id of hierarchy.promoted) {
    const child = tabs.get(id);
    const parent = tabs.get(hierarchy.parents.get(id) ?? "");
    const project = hierarchy.inherited.get(id);
    if (child && parent && project) promotions.set(id, {
      sessionId: child.sessionId, workspaceId: child.workspaceId, parentId: parent.id, parentSessionId: parent.sessionId, project,
    });
  }
}

function useTabHierarchy(source: OrderSource) {
  const registry = useLauncherDirsStore(state => state.view?.doc?.entries ?? emptyRegistry);
  useEffect(() => {
    const store = useLauncherDirsStore.getState();
    if (!store.view && !store.loading) void store.load();
  }, []);

  // Key the request by the set of seats, independent of layout, search,
  // status, selection and the arrival of cwd metadata.
  const ids = JSON.stringify(source.tabs.filter(t => tabRole(t) === "seat").map(t => t.id).sort());
  const [logged, setLogged] = useState(() => new Map<string, string>());
  useEffect(() => {
    let current = true;
    void readDashboardParents(JSON.parse(ids)).then(links => {
      if (current) setLogged(links);
    }).catch(() => { /* Layout origins and the last confirmed live links still work. */ });
    return () => { current = false; };
  }, [ids]);

  const previous = useRef<TabHierarchy | undefined>(undefined);
  const hierarchy = useMemo(() => projectHierarchy(source, registry, logged, previous.current ?? recallPromotions(source)),
    [source, registry, logged]);
  useLayoutEffect(() => {
    if (!source.tabs.length) return;
    previous.current = hierarchy;
    rememberPromotions(source, hierarchy);
  }, [source, hierarchy]);
  return hierarchy;
}

/** Keep heading membership, depth and sibling order. The live card models
 * are joined only after this step, so state marks and search stay current. */
function freezeSections(previous: OrderSection[], live: OrderSection[], launches: LaunchSlot[]): OrderSection[] {
  const pending = new Set(live.flatMap(s => s.rows.map(r => r.id)));
  const replacements = new Map(launches.map(slot => [slot.from, slot.to]));
  const sections = previous.flatMap(section => {
    const rows = section.rows.flatMap(row => {
      const kept = pending.delete(row.id) ? [row] : [];
      // The new terminal is visible before the asynchronous close completes.
      // Place it beside its launcher, or in the vacated slot after close.
      const next = replacements.get(row.id);
      if (next && pending.delete(next)) kept.push({ ...row, id: next });
      return kept;
    });
    return rows.length ? [{ ...section, rows }] : [];
  });
  if (pending.size) {
    const added = sections.find(s => s.key === "added");
    const rows = [...pending].map(id => ({ id, depth: 0 }));
    if (added) added.rows.push(...rows);
    else sections.push({ key: "added", title: dashboardStrings.addedTabs, rows });
  }
  return sections;
}

interface LaunchSlot {
  from: string;
  to: string;
  paneId: string;
  mode: DashboardListMode;
  projectKey?: string;
  key: string;
  title: string;
  sectionIndex: number;
  preceding: string[];
}

/** Only the launch action knows which two IDs correspond. Both may be
 * present for a render while the old launcher is being closed. */
function keepLaunchSlot(sections: OrderSection[], slot: LaunchSlot): OrderSection[] {
  const result = sections.flatMap(s => {
    const rows = s.rows.filter(r => r.id !== slot.to);
    return rows.length || s.key === slot.key ? [{ ...s, rows }] : [];
  });
  let target = result.find(s => s.key === slot.key);
  if (!target) {
    target = { key: slot.key, title: slot.title, rows: [] };
    result.splice(slot.sectionIndex, 0, target);
  }
  if (slot.mode === "activity") target.title = slot.title;
  const old = target.rows.findIndex(row => row.id === slot.from);
  const preceding = new Set(slot.preceding);
  const index = old < 0 ? target.rows.filter(r => preceding.has(r.id)).length : old + 1;
  target.rows.splice(index, 0, { id: slot.to, depth: 0 });
  return result;
}

export interface DashboardListRow {
  card: DashboardCardModel;
  depth: number;
  parentLabel?: string;
  childAnswers: number;
}
export interface DashboardListSection {
  key: string;
  title: string;
  rows: DashboardListRow[];
}

export function useDashboardTabOrder(
  cards: readonly DashboardCardModel[], filtered: readonly DashboardCardModel[],
  states: ReadonlyMap<string, DashboardDisplayState>, frozen: boolean,
) {
  const [mode, setMode] = useState<DashboardListMode>("project");
  // Keep the structural snapshot small. Do not serialize entire cards or
  // tabs, which can include transcripts and launch options.
  const evidence = useMemo(() => JSON.stringify(orderSource(cards)), [cards]);
  const source = useMemo<OrderSource>(() => JSON.parse(evidence), [evidence]);
  const hierarchy = useTabHierarchy(source);
  const live = useMemo(() => mode === "project" ? hierarchy.sections
    : activitySections(source, states, new Set(cards.filter(c => c.neverStarted).map(c => c.tab.id))),
  [mode, hierarchy, source, states, cards]);
  const last = useRef<{ mode: DashboardListMode; sections: OrderSection[] } | null>(null);
  const byId = new Map(cards.map(c => [c.tab.id, c]));
  const [launches, setLaunches] = useState<LaunchSlot[]>([]);
  const projectFor = (id: string) => hierarchy.sections.find(section => section.rows.some(row => row.id === id))?.key;
  const held = launches.filter(slot => {
    const card = byId.get(slot.to);
    if (!card || card.paneId !== slot.paneId) return false;
    if (byId.has(slot.from)) return true;
    const state = states.get(slot.to);
    const project = projectFor(slot.to);
    // A mode switch alone is reversible. A real activity or newly identified
    // project ends the initial handover and the normal ordering takes over.
    return (state === "idle" || state === "unknown")
      && (!project?.startsWith("project:") || project === slot.projectKey);
  });
  const prior = last.current;
  let ordered = live;
  if (frozen && prior?.mode === mode) {
    ordered = freezeSections(prior.sections, live, launches);
  } else {
    for (const slot of held) if (slot.mode === mode) ordered = keepLaunchSlot(ordered, slot);
  }
  useLayoutEffect(() => {
    last.current = { mode, sections: ordered };
    if (held.length !== launches.length) setLaunches(held);
  });

  function onLauncherReplaced(from: string, to: string) {
    const old = byId.get(from);
    const sectionIndex = ordered.findIndex(s => s.rows.some(r => r.id === from));
    if (!old || sectionIndex < 0) return;
    const { key, title, rows } = ordered[sectionIndex];
    const rowIndex = rows.findIndex(r => r.id === from);
    const slot = { from, to, paneId: old.paneId, mode, projectKey: projectFor(from), key, title, sectionIndex,
      preceding: rows.slice(0, rowIndex).map(row => row.id) };
    setLaunches(current => [...current, slot]);
  }

  const shown = new Map(filtered.map(c => [c.tab.id, c]));
  const answers = new Map<string, number>();
  if (mode === "project") {
    for (const [child, parent] of hierarchy.parents) {
      if (states.get(child) === "needsHuman") answers.set(parent, (answers.get(parent) ?? 0) + 1);
    }
  }
  const sections: DashboardListSection[] = [];
  const visibleCards: DashboardCardModel[] = [];
  for (const section of ordered) {
    const rows: DashboardListRow[] = [];
    for (const row of section.rows) {
      const card = shown.get(row.id);
      if (!card) continue;
      const parent = row.parentId && byId.get(row.parentId);
      const parentLabel = parent && (row.depth === 0 || row.depth > 3 || !shown.has(parent.tab.id)) ? parent.label : undefined;
      rows.push({ card, depth: Math.min(3, row.depth), parentLabel, childAnswers: answers.get(row.id) ?? 0 });
      visibleCards.push(card);
    }
    if (rows.length) sections.push({ key: section.key, title: section.title, rows });
  }
  const launcherBefore = (id: string | null) => frozen ? launches.find(slot => slot.to === id)?.from : undefined;
  return { mode, changeMode: setMode, sections, visibleCards, onLauncherReplaced, launcherBefore };
}
