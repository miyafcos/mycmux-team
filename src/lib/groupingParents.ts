import { invoke } from "@tauri-apps/api/core";
import { lineageClustersFromTabs, type GroupingScan } from "../components/layout/tabGrouping";

// Only the last scan is cached, so the instant plan never waits on IPC.
let recent = new Map<string, string>();

/** Supplement missing links in the scan only. Never change a saved origin,
 * turn an explicitly human tab into a child or join an absent parent. */
export function withGroupingParents(scan: GroupingScan, logged = recent): GroupingScan {
  const live = new Map(scan.tabs.map(tab => [tab.id, tab]));
  const delegated = new Map(scan.workspaces.flatMap(workspace => workspace.panes.flatMap(pane =>
    pane.tabs.map(tab => [tab.id, tab.delegatedByTabId] as const))));
  const links = new Map<string, string>();
  for (const tab of scan.tabs) {
    if (tab.origin?.kind === "human") continue;
    const parent = tab.origin?.parentTabId ?? delegated.get(tab.id) ?? logged.get(tab.id);
    if (parent && parent !== tab.id && live.has(parent)) links.set(tab.id, parent);
  }
  let changed = false;
  const tabs = scan.tabs.map(tab => {
    const parentTabId = links.get(tab.id);
    if (!parentTabId || tab.origin?.parentTabId) return tab;
    const visited = new Set([tab.id]);
    for (let id: string | undefined = parentTabId; id; id = links.get(id)) {
      if (visited.has(id)) return tab;
      visited.add(id);
    }
    changed = true;
    return { ...tab, origin: { kind: "agent" as const, parentTabId } };
  });
  return changed ? { ...scan, tabs, lineageClusters: lineageClustersFromTabs(tabs) } : scan;
}

export async function readGroupingParents(scan: GroupingScan): Promise<GroupingScan> {
  if (scan.tabs.length < 2 || !scan.tabs.some(t => t.origin?.kind !== "human" && !t.origin?.parentTabId)) return scan;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const records = await Promise.race([
      invoke<Record<string, string>>("read_grouping_spawn_parents", { tabIds: scan.tabs.map(t => t.id) }),
      new Promise<null>(resolve => { timeout = setTimeout(() => resolve(null), 1000); }),
    ]);
    if (records) recent = new Map(Object.entries(records));
  } catch {
    // Missing log or an older backend: explicit layout links still work.
  } finally {
    clearTimeout(timeout);
  }
  return withGroupingParents(scan);
}
