import type { PaneTab } from "../types";
import { invoke } from "@tauri-apps/api/core";
import { lineageClustersFromTabs, type GroupingScan } from "../components/layout/tabGrouping";

// Only the last scan is cached, so the instant plan never waits on IPC.
let recent = new Map<string, string>();

interface DashboardParents {
  tabs: readonly PaneTab[];
  bridgeClosed: true;
  /** Last visible links, to cover a middle tab closing before the next log read. */
  previous?: ReadonlyMap<string, string>;
}

/** Supplement missing links in a scan or return the live links for the
 * dashboard. The dashboard never populates the rearrangement cache. */
export function withGroupingParents(scan: GroupingScan, logged?: ReadonlyMap<string, string>, includeOrigins?: boolean): GroupingScan;
export function withGroupingParents(scan: DashboardParents, logged: ReadonlyMap<string, string>): Map<string, string>;
export function withGroupingParents(scan: GroupingScan | DashboardParents, logged: ReadonlyMap<string, string> = recent, includeOrigins = false) {
  const live = new Set(scan.tabs.map(tab => tab.id));
  const dashboard = "bridgeClosed" in scan;
  const delegated = new Map((dashboard ? scan.tabs : scan.workspaces.flatMap(w => w.panes.flatMap(p => p.tabs)))
    .map(tab => [tab.id, tab.delegatedByTabId] as const));
  const links = new Map<string, string>();
  for (const tab of scan.tabs) {
    if (tab.origin?.kind === "human") continue;
    let parent = tab.origin?.parentTabId ?? delegated.get(tab.id) ?? logged.get(tab.id);
    if (dashboard && parent !== tab.id && (!parent || !live.has(parent))) {
      // A stored origin may still point to the closed tab. Only bridge
      // through observed ancestors, never infer a parent from a name.
      const prior = scan.previous;
      let ancestor = parent ?? prior?.get(tab.id);
      const visited = new Set([tab.id]);
      while (ancestor && !live.has(ancestor) && !visited.has(ancestor)) {
        visited.add(ancestor);
        ancestor = prior?.get(ancestor);
      }
      const recorded = logged.get(tab.id);
      const lastLive = prior?.get(tab.id);
      parent = recorded && live.has(recorded) ? recorded : visited.size > 1 && ancestor ? ancestor : lastLive;
    }
    if (parent && parent !== tab.id && live.has(parent)) links.set(tab.id, parent);
  }
  const valid = (child: string, parent: string) => {
    const visited = new Set([child]);
    for (let id: string | undefined = parent; id; id = links.get(id)) {
      if (visited.has(id)) return false;
      visited.add(id);
    }
    return true;
  };
  if (dashboard) return new Map([...links].filter(([child, parent]) => valid(child, parent)));
  let changed = false;
  const tabs = scan.tabs.map(tab => {
    const parentTabId = links.get(tab.id);
    // A closed parent still identifies the opener, but cannot be a destination.
    const recorded = logged.get(tab.id);
    if (includeOrigins && !tab.origin && !parentTabId && recorded !== undefined && !live.has(recorded)) {
      changed = true;
      return { ...tab, origin: { kind: "agent" as const } };
    }
    if (!parentTabId || tab.origin?.parentTabId || !valid(tab.id, parentTabId)) return tab;
    changed = true;
    return { ...tab, origin: { kind: "agent" as const, parentTabId } };
  });
  return changed ? { ...scan, tabs, lineageClusters: lineageClustersFromTabs(tabs) } : scan;
}

export async function readDashboardParents(tabIds: string[]): Promise<Map<string, string>> {
  if (tabIds.length < 2) return new Map();
  const records = await invoke<Record<string, string>>("read_grouping_spawn_parents", { tabIds, bridgeClosed: true });
  return new Map(Object.entries(records ?? {}));
}

export async function readGroupingParents(scan: GroupingScan, includeOrigins = false): Promise<GroupingScan> {
  if ((!includeOrigins && scan.tabs.length < 2) || !scan.tabs.some(t => t.origin?.kind !== "human" && !t.origin?.parentTabId)) return scan;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const records = await Promise.race([
      invoke<Record<string, string>>("read_grouping_spawn_parents", { tabIds: scan.tabs.map(t => t.id), includeOrigins }),
      new Promise<null>(resolve => { timeout = setTimeout(() => resolve(null), 1000); }),
    ]);
    if (records) recent = new Map(Object.entries(records));
  } catch {
    // Missing log or an older backend: explicit layout links still work.
  } finally {
    clearTimeout(timeout);
  }
  return withGroupingParents(scan, recent, includeOrigins);
}
