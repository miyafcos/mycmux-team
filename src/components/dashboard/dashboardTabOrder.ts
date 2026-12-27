import { withGroupingParents } from "../../lib/groupingParents";
import { tabsInVisualOrder } from "../../lib/layoutMutation";
import { registeredTabProject, resolvePaneIdentities, type IdentityWorkspace, type PaneProject, type ProjectRegistration } from "../../lib/paneIdentity";
import type { PaneTab } from "../../types";
import { SEAT_SECTIONS, SEAT_SECTION_TITLES, type SeatSection } from "../../lib/seatPresentation";
import type { DashboardCardModel } from "./dashboardModel";
import { dashboardStrings } from "./dashboardStrings";
import { shownName } from "../../lib/autoNameOwnership";

export type DashboardListMode = "project" | "activity";
export interface OrderRow {
  id: string;
  depth: number;
  parentId?: string;
  registeredProject?: string;
}
export interface OrderSection {
  key: string;
  title: string;
  rows: OrderRow[];
}

export function tabRole(tab: Pick<PaneTab, "type" | "presetId">) {
  if (tab.type === "launcher") return "launcher";
  if (tab.type === "browser" || tab.type === "online" || (tab.type === "web" && tab.presetId === "browser")) return "document";
  return "seat";
}

interface OrderTab extends PaneTab {
  workspaceId: string;
  cwd: string;
}
export interface OrderSource {
  workspaces: IdentityWorkspace[];
  tabs: OrderTab[];
}

type SourceCard = Pick<DashboardCardModel, "tab" | "workspace" | "windowLabel" | "metadata">;

/** Only structural evidence enters the project calculation. Never use the
 * process title, the most recent instruction or the current pane's cwd. */
export function orderSource(cards: readonly SourceCard[]): OrderSource {
  const byId = new Map(cards.map(card => [card.tab.id, card]));
  const workspaces: IdentityWorkspace[] = [];
  const tabs: OrderTab[] = [];
  for (const ws of new Set(cards.map(card => card.workspace))) {
    const visible = tabsInVisualOrder([ws]);
    const owner = byId.get(visible[0]?.id)?.windowLabel;
    const workspaceId = JSON.stringify([owner, ws.id]);
    workspaces.push({ id: workspaceId, name: ws.name, nameSource: ws.nameSource });
    for (const tab of visible) {
      const card = byId.get(tab.id);
      if (!card) continue;
      const role = tabRole(tab);
      tabs.push({
        workspaceId, id: tab.id, sessionId: tab.sessionId, agentId: tab.agentId,
        type: tab.type, presetId: tab.presetId, lifecycle: tab.lifecycle,
        origin: tab.origin, delegatedByTabId: tab.delegatedByTabId,
        label: role === "seat" && tab.labelSource === "user" ? tab.label : undefined,
        labelSource: role === "seat" ? tab.labelSource : undefined,
        cwd: (role === "document" ? tab.sourcePath || tab.htmlPath : card.metadata?.cwd?.trim()) || tab.cwd || "",
      });
    }
  }
  return { workspaces, tabs };
}

export interface TabHierarchy {
  sections: OrderSection[];
  parents: Map<string, string>;
  inherited: Map<string, PaneProject>;
  promoted: Set<string>;
}

function numberDuplicateTitles(sections: OrderSection[]): OrderSection[] {
  const counts = new Map<string, number>();
  for (const { title } of sections) counts.set(title, (counts.get(title) ?? 0) + 1);
  const seen = new Map<string, number>();
  for (const section of sections) {
    const title = section.title;
    if (counts.get(title) === 1) continue;
    const n = (seen.get(title) ?? 0) + 1;
    seen.set(title, n);
    section.title = title + " " + (n <= 20 ? String.fromCodePoint(0x245f + n) : "(" + n + ")");
  }
  return sections;
}

/** Shared by the dashboard and any future explicit rearrangement. No writes
 * to a workspace, persistent tab, selection or grouping undo record. */
export function projectHierarchy(
  source: OrderSource, registry: readonly ProjectRegistration[],
  logged: ReadonlyMap<string, string>, previous?: TabHierarchy,
): TabHierarchy {
  const { tabs, workspaces } = source;
  const seats = tabs.filter(t => tabRole(t) === "seat");
  const parents = withGroupingParents({ tabs: seats, bridgeClosed: true, previous: previous?.parents }, logged);
  const live = new Set(seats.map(t => t.id));
  const promoted = new Set<string>();
  const identity = resolvePaneIdentities({
    dashboard: true, grouping: true, allowLabelProjects: true, registry, workspaces,
    tabs: tabs.map(tab => {
      const parentTabId = parents.get(tab.id);
      const formerParent = previous?.parents.get(tab.id);
      const bridged = formerParent && parentTabId && (!live.has(formerParent)
        || (previous?.promoted.has(tab.id) && formerParent === parentTabId));
      const promotedProject = bridged ? previous?.inherited.get(tab.id) : undefined;
      if (promotedProject) promoted.add(tab.id);
      return { ...tab, parentTabId, promotedProject };
    }),
  });
  const inherited = new Map<string, PaneProject>();
  const groups = new Map<string, OrderSection & { members: OrderTab[] }>();
  const sections: OrderSection[] = [];
  const byWorkspace = new Map<string, OrderTab[]>();
  for (const tab of tabs) {
    const members = byWorkspace.get(tab.workspaceId) ?? [];
    members.push(tab);
    byWorkspace.set(tab.workspaceId, members);
  }
  // A project owns the position of its first workspace. Put that workspace's
  // unclassified remainder immediately after its identified projects.
  for (const workspace of workspaces) {
    const local: OrderSection[] = [];
    let remainder: OrderSection | undefined;
    for (const tab of byWorkspace.get(workspace.id) ?? []) {
      const found = identity.tabs.get(tab.id)!;
      const project = found.project;
      if (project && found.projectReason === "lineage") inherited.set(tab.id, project);
      const key = project ? "project:" + project.key : "place:" + workspace.id;
      let group = groups.get(key);
      if (!group) {
        group = { key, title: project?.display ?? shownName(workspace.name), members: [], rows: [] };
        groups.set(key, group);
        if (project) local.push(group);
        else remainder = group;
      }
      group.members.push(tab);
    }
    sections.push(...local);
    if (remainder) sections.push(remainder);
  }

  for (const group of groups.values()) {
    const ids = new Set(group.members.map(t => t.id));
    const children = new Map<string, string[]>();
    const roots: OrderTab[] = [];
    for (const tab of group.members) {
      const parent = parents.get(tab.id);
      if (!parent || !ids.has(parent)) roots.push(tab);
      else {
        const siblings = children.get(parent) ?? [];
        siblings.push(tab.id);
        children.set(parent, siblings);
      }
    }
    const rank = (tab: OrderTab) => children.has(tab.id) ? 0
      : tabRole(tab) === "seat" ? 1 : tabRole(tab) === "document" ? 2 : 3;
    // Stable root and sibling order is the visual order, even if a child
    // appears before its parent. Use an explicit stack for deep trees.
    const stack = roots.sort((a, b) => rank(a) - rank(b)).reverse().map(t => ({ id: t.id, depth: 0 }));
    while (stack.length) {
      const row = stack.pop()!;
      const found = identity.tabs.get(row.id);
      const registeredProject = found?.projectReason === "folder_registry" && found.project
        && group.key === "project:" + found.project.key ? registeredTabProject(found.project.display).name : undefined;
      group.rows.push({ ...row, parentId: parents.get(row.id), registeredProject });
      const nested = children.get(row.id) ?? [];
      for (let i = nested.length - 1; i >= 0; i--) stack.push({ id: nested[i], depth: row.depth + 1 });
    }
  }
  return { sections: numberDuplicateTitles(sections.map(({ key, title, rows }) => ({ key, title, rows }))), parents, inherited, promoted };
}

/** Headings from the top: the seat's own order, then tabs never opened. Rows whose first
 * value is still on the way wait at the end without a heading. */
const activityOrder = [...SEAT_SECTIONS, "notStarted", "pending"] as const;

export function activitySections(source: OrderSource, states: ReadonlyMap<string, SeatSection | null>,
  neverStarted: ReadonlySet<string>): OrderSection[] {
  const buckets = new Map<string, OrderRow[]>();
  const viewers = new Map<string, Set<"document" | "launcher">>();
  for (const tab of source.tabs) {
    const state = states.get(tab.id) ?? null;
    const unstarted = state === null || state === "idle"
      ? tab.lifecycle === "declared" || neverStarted.has(tab.id)
      : state === "unknown" && neverStarted.has(tab.id);
    const role = tabRole(tab);
    if (role !== "seat") {
      const roles = viewers.get(tab.workspaceId) ?? new Set();
      roles.add(role);
      viewers.set(tab.workspaceId, roles);
    }
    const key = role !== "seat" ? tab.workspaceId
      : unstarted ? "notStarted" : state ?? "pending";
    const rows = buckets.get(key) ?? [];
    rows.push({ id: tab.id, depth: 0 });
    buckets.set(key, rows);
  }
  const sections: OrderSection[] = [];
  for (const key of activityOrder) {
    const rows = buckets.get(key);
    if (!rows) continue;
    const title = key === "notStarted" ? dashboardStrings.stateNotStarted
      : key === "pending" ? "" : SEAT_SECTION_TITLES[key];
    sections.push({ key, title, rows });
  }
  const rest = source.workspaces.flatMap(({ id, name }) => {
    const rows = buckets.get(id);
    const roles = viewers.get(id);
    if (!rows || !roles) return [];
    const title = dashboardStrings.viewersInPlace(name, roles.has("document"), roles.has("launcher"));
    return [{ key: "place:" + id, title, rows }];
  });
  return [...sections, ...numberDuplicateTitles(rest)];
}
