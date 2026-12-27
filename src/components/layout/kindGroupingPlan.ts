/** Between the stored workspaces, the kind calculation (`kindGrouping.ts`) and the apply engine. */
import { normalizeDisplayAgentKind } from "../../lib/agentDisplayKind";
import { humanSentAnswer } from "../../lib/humanSent";
import type { PtyMetadataSnapshot, WindowFragment } from "../../lib/ipc";
import { launcherDraftTabIds } from "../../lib/launcherDrafts";
import { reconcileSplitColumnsForPanes } from "../../lib/layoutColumns";
import { getTabDisplayLabel } from "../../lib/tabDisplayLabel";
import { resolveTabMark, type TabMarkInput } from "../../lib/tabMark";
import type { PaneMetadata, PaneVolatileMetadata } from "../../stores/paneMetadataStore";
import type { Pane, PaneTab, Workspace } from "../../types";
import { columnsOf, keepsGivenName, type KindPlan, type KindTab } from "./kindGrouping";
import {
  TAB_GROUPING_MAX_APPLY_COLUMNS,
  TAB_GROUPING_NAME_MAX,
  type AnalysisBaselineEntry,
  type GroupingGroup,
  type GroupingPlan,
} from "./tabGrouping";

export interface KindSources {
  workspaces: readonly Workspace[];
  activeWorkspaceId: string | null;
  activeSessionId: string | null;
  metadata: Readonly<Record<string, PaneMetadata | undefined>>;
  volatileMetadata?: Readonly<Record<string, PaneVolatileMetadata | undefined>>;
  displayNames?: ReadonlyMap<string, string>;
  /** Project and attribute by tab id. */
  labels?: ReadonlyMap<string, { project: string; attribute: string }>;
  /** A launch record can outlive the parent tab. */
  parents?: ReadonlyMap<string, string | undefined>;
  sentAnswer?: typeof humanSentAnswer;
}

/** A running terminal can have a different mark from the one saved on its tab. */
export function kindTabIdentity(
  tab: TabMarkInput & Pick<PaneTab, "agentSessionId" | "claudeSessionId">,
  meta?: PaneMetadata,
  live?: PaneVolatileMetadata,
) {
  if (tab.type && tab.type !== "terminal") return { agentKind: "", agentSessionId: undefined };
  const liveKind = live?.ptyAlive && live.liveAgentObservationKnown !== false ? live.liveAgentKind : undefined;
  const agentKind = liveKind !== undefined
    ? resolveTabMark(tab, liveKind)?.kind
    : normalizeDisplayAgentKind(meta?.agentKind) ?? resolveTabMark(tab)?.kind
      ?? normalizeDisplayAgentKind(tab.launchEnv?.MYCMUX_AGENT_KIND ?? tab.launchEnv?.MYCMUX_RESUME);
  const agentSessionId = meta?.agentSessionId || meta?.claudeSessionId || tab.agentSessionId || tab.claudeSessionId
    || (liveKind ? live?.liveAgentSessionId : undefined);
  return { agentKind: agentKind ?? "", agentSessionId };
}

/** Read in the same row order that columnsOf writes. */
export function kindPanesInOrder(workspace: Workspace): Pane[] {
  const byId = new Map(workspace.panes.map(pane => [pane.id, pane]));
  const columns = reconcileSplitColumnsForPanes(workspace.splitColumns, [...byId.keys()]);
  const rows: Pane[][] = [];
  for (const column of columns) column.forEach((id, row) => (rows[row] ??= []).push(byId.get(id)!));
  return rows.flat();
}

/**
 * Every tab of every kind, running or not: a conversation that has not been
 * opened since the restart is arranged like the others.
 */
export function collectKindTabs(sources: KindSources): KindTab[] {
  const { workspaces, metadata, sentAnswer = humanSentAnswer } = sources;
  const drafts = launcherDraftTabIds();
  const all = workspaces.flatMap((workspace) => workspace.panes.flatMap((pane) => pane.tabs));
  const selected = all.find((tab) => tab.sessionId && tab.sessionId === sources.activeSessionId)?.id
    ?? workspaces.find((workspace) => workspace.id === sources.activeWorkspaceId)?.panes.find((pane) => pane.tabs.length)?.activeTabId;

  return workspaces.flatMap((workspace) => {
    return kindPanesInOrder(workspace).flatMap((pane, column) => {
      const shown = pane.tabs.some((tab) => tab.id === pane.activeTabId) ? pane.activeTabId : pane.tabs[0]?.id;
      return pane.tabs.map((tab): KindTab => {
        const { agentKind, agentSessionId } = kindTabIdentity(tab, metadata[tab.sessionId], sources.volatileMetadata?.[tab.sessionId]);
        const parent = tab.origin?.kind === "human" ? undefined
          : tab.origin?.parentTabId ?? tab.delegatedByTabId ?? sources.parents?.get(tab.id);
        const front = tab.id === shown;
        // Unknown opener counts as a person. An AI-opened child needs a message
        // from a person; one older than that record is judged by what shows now.
        const conversation = Boolean(agentSessionId || agentKind) && tab.lifecycle !== "declared";
        let human = front;
        if (conversation) {
          if (tab.origin?.kind === "human" || (tab.origin?.kind !== "agent" && !parent && !sources.parents?.has(tab.id))) human = true;
          else {
            const answer = sentAnswer([tab.sessionId, agentSessionId], tab.delegatedAt);
            human = answer === "unknown" ? front : answer === "sent";
          }
        }
        return {
          id: tab.id,
          name: sources.displayNames?.get(tab.id) ?? getTabDisplayLabel(tab, front, metadata, sources.volatileMetadata),
          project: sources.labels?.get(tab.id)?.project ?? "",
          attribute: sources.labels?.get(tab.id)?.attribute ?? "不明",
          conversation,
          human,
          workspace: workspace.id,
          column,
          front,
          active: tab.id === selected,
          parent: parent ?? "",
          type: tab.type ?? "terminal",
          pinned: pane.pinnedTabId === tab.id,
          draft: drafts.has(tab.id),
        };
      });
    });
  });
}

/** `manual` are the names the user gave; `all` keeps new names from colliding. */
export function kindWorkspaceNames(workspaces: readonly Workspace[]): { manual: Record<string, string>; all: Record<string, string> } {
  const entries = (list: readonly Workspace[]) => Object.fromEntries(list.map((workspace) => [workspace.id, workspace.name]));
  return { manual: entries(workspaces.filter((workspace) => workspace.nameSource !== "auto")), all: entries(workspaces) };
}

export function kindBaseline(workspaces: readonly Workspace[]): AnalysisBaselineEntry[] {
  return workspaces.flatMap((workspace) => workspace.panes.flatMap((pane) => pane.tabs.map((tab) => (
    { tabId: tab.id, workspaceId: workspace.id, paneId: pane.id, sessionId: tab.sessionId }
  ))));
}

const PLAN_TITLES: Record<KindPlan["key"], string> = {
  kind: "種類ごと",
  fewer: "もっと少なく",
  keep_named: "名前を付けたワークスペースは残す",
};

const short = (text: string) => [...text.replace(/[\u0000-\u001f\u007f]/g, " ").trim()]
  .slice(0, TAB_GROUPING_NAME_MAX).join("").trim();

/**
 * One calculated plan as a plan the engine can preview, edit, apply and undo.
 * `blocked` says why it cannot be applied. Tabs to close and workspaces that
 * disappear are read from a preview (`closeTabIds`, `emptyWorkspaceIds`).
 */
export function toGroupingPlan(
  workspaces: readonly Workspace[],
  tabs: readonly KindTab[],
  source: KindPlan,
  rows: 1 | 2 = 1,
): { plan: GroupingPlan; blocked: string | null } {
  const byId = new Map(tabs.map((tab) => [tab.id, tab]));
  const paneByTab = new Map<string, Pane>(workspaces.flatMap((workspace) => workspace.panes.flatMap((pane) => (
    pane.tabs.map((tab) => [tab.id, pane] as const)
  ))));
  const placed = new Set<string>(source.close);
  const given = kindWorkspaceNames(workspaces).manual;
  const groups: GroupingGroup[] = [];
  for (const [index, space] of source.workspaces.entries()) {
    if (space.keep) continue;
    const columns = columnsOf(space.front, rows).map((column) => ({
      panes: column.map((id) => {
        const tab = byId.get(id)!;
        const tabIds = [id, ...(space.back[id] ?? [])];
        tabIds.forEach((item) => placed.add(item));
        return {
          title: short(tab.name) || "タブ",
          role: "unspecified" as const,
          tabIds,
          // A pinned tab keeps its pane, and with it the pin.
          ...(tab.pinned ? { existingPaneId: paneByTab.get(id)!.id } : {}),
        };
      }),
    }));
    const tabIds = columns.flatMap((column) => column.panes.flatMap((pane) => pane.tabIds));
    const autoNamed = space.from !== null && given[space.from] !== undefined
      && !keepsGivenName(tabs, space.from, new Set(tabIds));
    groups.push({
      groupId: `kind-${index}`,
      title: short(space.name) || "タブ",
      disposition: "reorganize",
      destination: space.from
        ? { kind: "existing_workspace", workspaceId: space.from, proposedName: space.name, ...(autoNamed ? { autoNamed } : {}) }
        : { kind: "new_workspace", proposedName: space.name },
      layout: { columns },
      tabIds,
      adopted: true,
    });
  }
  const result: { plan: GroupingPlan } = {
    plan: {
      nameSource: "evidence",
      planId: `kind-${source.key}`,
      title: PLAN_TITLES[source.key],
      rationale: "",
      strategy: "kind",
      groups,
      unassignedTabIds: tabs.filter((tab) => !placed.has(tab.id)).map((tab) => tab.id),
      warnings: [],
      closeTabIds: [...source.close],
    },
  };
  return { ...result, blocked: kindBlockedReason(result.plan) };
}

/** Why a plan by kind cannot be applied, before the engine is asked. */
export function kindBlockedReason(plan: GroupingPlan): string | null {
  return plan.groups.some((group) => (group.layout?.columns.length ?? 0) > TAB_GROUPING_MAX_APPLY_COLUMNS)
    ? `固定したタブだけで、横に ${TAB_GROUPING_MAX_APPLY_COLUMNS} 個を超えます。固定を外してください`
    : null;
}

/** Conversations in the other windows, which a rearrangement leaves alone. */
export function countOtherWindowConversations(
  fragments: readonly WindowFragment[],
  ownLabel: string,
  ownWorkspaceIds: Iterable<string>,
  processes: PtyMetadataSnapshot = {},
): number {
  const seen = new Set(ownWorkspaceIds);
  let count = 0;
  for (const fragment of fragments) {
    if (fragment.window_label === ownLabel) continue;
    // A workspace on its way between windows is listed twice.
    for (const workspace of fragment.workspaces ?? []) {
      if (seen.has(workspace.id)) continue;
      seen.add(workspace.id);
      for (const pane of workspace.panes) for (const tab of pane.tabs ?? []) {
        const process = tab.session_id ? processes[tab.session_id] : undefined;
        const { agentKind, agentSessionId } = kindTabIdentity({
          type: tab.type ?? undefined,
          agentKind: tab.agent_kind ?? undefined,
          agentSessionId: tab.agent_session_id ?? undefined,
          claudeSessionId: tab.claude_session_id ?? undefined,
          lastProcess: tab.last_process ?? undefined,
          launchEnv: tab.launch_env ?? undefined,
        }, process?.agent_session_trusted === false ? undefined : {
          agentKind: process?.agent_kind,
          agentSessionId: process?.agent_session_id ?? process?.claude_session_id,
        }, process && {
          ptyAlive: true,
          liveAgentKind: process.live_agent_kind,
          liveAgentObservationKnown: Boolean(process.process_name || process.live_agent_kind),
        });
        if (agentKind || agentSessionId) count++;
      }
    }
  }
  return count;
}
