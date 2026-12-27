/**
 * What the 「種類ごと」 screen puts around the calculation: the width the first
 * number comes from, the tabs and their projects, and the plans the panel shows.
 */
import { withGroupingParents } from "../../lib/groupingParents";
import type { StoredTabName } from "../../lib/ipc";
import type { ProjectRegistration } from "../../lib/paneIdentity";
import { namingKey, namingKind, tabNameIdentity } from "../../lib/tabNames";
import type { PaneMetadata, PaneVolatileMetadata } from "../../stores/paneMetadataStore";
import type { Workspace } from "../../types";
import { tabGroupingStrings } from "../dashboard/dashboardStrings";
import {
  ATTRIBUTE_GROUPING_VERSION,
  ATTRIBUTE_VALUES,
  type AttributeTab,
  buildAttributeGroupingPrompt,
  collectAttributeTabs,
  judgeAttributeGrouping,
  normalizeAttributeName,
  parseAttributeGroupingOutput,
  registeredAttribute,
} from "./attributeGrouping";
import { defaultCapacity, planByCapacity } from "./kindGrouping";
import { collectKindTabs, kindBaseline, kindPanesInOrder, kindTabIdentity, kindWorkspaceNames, toGroupingPlan } from "./kindGroupingPlan";
import type { GroupingAnalysisResult, GroupingScan, GroupingTab } from "./tabGrouping";

export interface KindChoice { count: number; rows: 1 | 2 }
export interface KindLabel { project: string; attribute: string }

/** The number is remembered for each monitor width and scale. */
export const displayKey = (): string => `${window.screen.width}@${window.devicePixelRatio || 1}`;

export function kindChoice(kept: KindChoice | undefined, width: number, cell: number): KindChoice {
  const count = kept && Number.isInteger(kept.count) && kept.count >= 1 && kept.count <= 10
    ? kept.count : defaultCapacity(width, cell);
  return { count, rows: kept?.rows === 2 && count > 1 ? 2 : 1 };
}

/** One half-width character of the terminal font, in px. */
export function terminalCellWidth(fontSize: number, fontFamily: string): number {
  const sample = "0".repeat(20);
  let width = 0;
  try {
    const context = document.createElement("canvas").getContext("2d");
    if (context) {
      context.font = `${fontSize}px ${fontFamily}`;
      width = context.measureText(sample).width / sample.length;
    }
  } catch {
    // Without a canvas the usual monospace ratio is close enough.
  }
  return width > 0 ? width : fontSize * 0.6;
}

type KindScanTab = GroupingTab & { nameKey?: string };

function scanNameKey(scan: GroupingScan, tab: KindScanTab): string {
  if (tab.nameKey) return tab.nameKey;
  // A general grouping scan has a display kind and keeps the account on the original tab.
  const source = scan.workspaces.find(w => w.id === tab.workspaceId)?.panes.find(p => p.id === tab.paneId)
    ?.tabs.find(t => t.id === tab.id && t.sessionId === tab.sessionId);
  return namingKey({
    tabId: tab.id, kind: namingKind(tab.agentKind) ?? tab.agentKind, agentSessionId: tab.agentSessionId,
    accountId: source?.agentAccountId ?? source?.launchEnv?.MYCMUX_LAUNCH_ACCOUNT,
  });
}

/** Every tab of every kind, including those not opened since the start. */
export function kindScan(
  workspaces: Workspace[],
  metadata: Readonly<Record<string, PaneMetadata | undefined>>,
  now = Date.now(),
  volatileMetadata?: Readonly<Record<string, PaneVolatileMetadata | undefined>>,
): GroupingScan {
  const tabs: GroupingTab[] = workspaces.flatMap((workspace) => {
    return kindPanesInOrder(workspace)
      .flatMap((pane, column) => {
        return pane.tabs.map((tab): KindScanTab => {
          const meta = metadata[tab.sessionId];
          const live = volatileMetadata?.[tab.sessionId];
          return {
            id: tab.id,
            sessionId: tab.sessionId,
            label: tab.label ?? "",
            labelSource: tab.labelSource,
            displayName: tab.displayName,
            nameKey: namingKey(tabNameIdentity(tab, meta, live)),
            ...kindTabIdentity(tab, meta, live),
            cwd: meta?.cwd || tab.cwd || pane.cwd || "",
            origin: tab.origin,
            workspaceId: workspace.id,
            workspaceName: workspace.name,
            paneId: pane.id,
            column: column + 1,
            lastOutputAt: null,
            tail: [],
          };
        });
      });
  });
  return withGroupingParents({
    scannedAt: now,
    tabs,
    lineageClusters: [],
    baseline: kindBaseline(workspaces),
    workspaceIds: workspaces.map((workspace) => workspace.id),
    workspaces,
  }, undefined, true);
}

const known = (attribute: string | undefined): string | undefined => (
  attribute && attribute !== "不明" && (ATTRIBUTE_VALUES as readonly string[]).includes(attribute) ? attribute : undefined
);

/** What the AI said, for as long as this window lives. A tab is asked about once. */
const answers = new Map<string, KindLabel | undefined>();
let pending: Promise<void> | undefined;

export function forgetKindAnswers(): void {
  answers.clear();
  pending = undefined;
}

/** 「再分析する」: ask again about the tabs that got no answer. */
export function askKindAgain(): void {
  pending = undefined;
  for (const [key, answer] of answers) if (!answer?.project) answers.delete(key);
}

/**
 * A folder registration can change after a name was saved.
 * `undecided` are conversations still to ask about.
 */
export function kindLabels(
  scan: GroupingScan,
  registry: readonly ProjectRegistration[],
  names: Readonly<Record<string, StoredTabName>>,
) {
  const labels = new Map<string, KindLabel>();
  const undecided: string[] = [];
  const keys = new Map<string, string>();
  const tabs: AttributeTab[] = [];
  const found = collectAttributeTabs(scan, registry);
  scan.tabs.forEach((tab: KindScanTab, index) => {
    const key = scanNameKey(scan, tab);
    const kept = names[key];
    const answer = answers.get(key);
    const entry = found[index];
    const project = (entry.projectReason === "folder_registry" && entry.fixedProject)
      || kept?.project?.trim() || entry.fixedProject || answer?.project || "";
    const attribute = known(kept?.attribute) ?? known(answer?.attribute)
      ?? known(registeredAttribute(entry, registry)) ?? "不明";
    labels.set(tab.id, { project, attribute });
    if (!tab.agentKind && !tab.agentSessionId) return;
    keys.set(tab.id, key);
    if (!project && !answers.has(key)) undecided.push(tab.id);
    tabs.push(project && project !== entry.fixedProject
      ? { ...entry, fixedProject: project, fixedKey: project, projectReason: "alias" }
      : entry);
  });
  return { labels, undecided, keys, tabs, registry, pending };
}

/** The panel can close and reopen while the same question is still in flight. */
export function askKindProjects(
  { undecided, keys, tabs, registry }: ReturnType<typeof kindLabels>,
  judge: (prompt: string) => Promise<string>,
): Promise<void> {
  if (pending) return pending;
  const targets = new Set(undecided.filter((id) => !answers.has(keys.get(id)!)));
  if (targets.size === 0) return Promise.resolve();
  for (const id of targets) answers.set(keys.get(id)!, undefined);
  const request: Promise<void> = Promise.resolve()
    .then(() => judge(`${ATTRIBUTE_GROUPING_VERSION}\n${buildAttributeGroupingPrompt(tabs, registry)}`))
    .then((raw) => {
      // A newer analysis may have been requested while this one was running.
      if (pending !== request) return;
      const judged = judgeAttributeGrouping(tabs, parseAttributeGroupingOutput(raw), registry);
      const attributes = new Map(judged.projects.map((item) => [normalizeAttributeName(item.name), item.attribute]));
      for (const tab of judged.tabs) {
        if (!targets.has(tab.tabId)) continue;
        const project = tab.source === "rejected" ? "" : tab.project;
        answers.set(keys.get(tab.tabId)!, { project, attribute: attributes.get(normalizeAttributeName(tab.project)) ?? "不明" });
      }
    })
    .finally(() => {
      if (pending === request) pending = undefined;
    });
  pending = request;
  return request;
}

/** The one to three plans for a number of tabs side by side, ready for the panel. */
export function buildKindAnalysis(input: {
  scan: GroupingScan;
  labels: ReadonlyMap<string, KindLabel>;
  displayNames?: ReadonlyMap<string, string>;
  choice: KindChoice;
  activeWorkspaceId: string | null;
  activeSessionId: string | null;
  metadata: Readonly<Record<string, PaneMetadata | undefined>>;
  volatileMetadata?: Readonly<Record<string, PaneVolatileMetadata | undefined>>;
}): GroupingAnalysisResult {
  const { scan, choice } = input;
  const tabs = collectKindTabs({
    workspaces: scan.workspaces,
    activeWorkspaceId: input.activeWorkspaceId,
    activeSessionId: input.activeSessionId,
    metadata: input.metadata,
    volatileMetadata: input.volatileMetadata,
    labels: input.labels,
    displayNames: input.displayNames,
    parents: new Map(scan.tabs.flatMap((tab) => tab.origin?.kind === "agent" ? [[tab.id, tab.origin.parentTabId] as const] : [])),
  });
  const names = kindWorkspaceNames(scan.workspaces);
  const plans = planByCapacity(tabs, choice.count, names.manual, names.all).plans
    .map((source) => toGroupingPlan(scan.workspaces, tabs, source, choice.rows).plan);
  return {
    scan,
    retried: false,
    raw: "",
    parsed: plans.length
      ? { status: "ok", plans, droppedPlans: [], comparisonInsufficient: false, raw: "" }
      : { status: "invalid", reason: tabGroupingStrings.kindNoTabs, issues: [], raw: "", validPlans: [] },
  };
}

/** Include panes left in place and count each destination once, in preview order. */
export function kindPlanSpaces(after: readonly Workspace[]): { id: string; name: string; count: number }[] {
  return after.map(({ id, name, panes }) => ({ id, name, count: panes.length }));
}
