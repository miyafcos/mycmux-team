
import type { PtyMetadataSnapshot, SessionOutputSnapshot } from "../../lib/ipc";
import { reconcileSplitColumnsForPanes } from "../../lib/layoutColumns";
import type { PaneMetadata } from "../../stores/paneMetadataStore";
import { attentionCategory, type SessionAttention } from "../../stores/sessionAttentionStore";
import { isSeatRunning } from "../../lib/seat";
import { petAssignmentSettings } from "../../stores/petSettingsStore";
import { useWorkspaceListStore } from "../../stores/workspaceListStore";
import { choosePetAssignment, petRandomFromSeed, planPetAssignments, type PetAssignmentSettings } from "../../lib/petAssignment";
import type { Pane, PaneTab, Workspace } from "../../types";
import { aiProviderDef, type AiProviderId } from "../../lib/aiModels";
import { aiSettingsStrings } from "../settings/settingsStrings";
import {
  hasFallbackQuestion, isIgnoredPromptDecoration, type SweepQuestion,
} from "./tabSweep";
import { processStatusReasonForTab } from "./socketCommands";
import { normalizeDisplayAgentKind, resolveDisplayAgentKind } from "../../lib/agentDisplayKind";
import type { SessionHistoryStatus } from "../../lib/sessionTitles";
import { shownName } from "../../lib/autoNameOwnership";

/**
 * Benchmarked on 2026-08-29 with the measured 19-tab prompt and luna/medium.
 * Eight lines (134.43s) lost IDs, and ten (113.16s) still missed one tab in
 * one plan. Twelve (114.09s) kept all 19 IDs exactly once in all three plans,
 * preserved every lineage cluster, and retained project/role/minimal variants.
 */
export const TAB_GROUPING_TAIL_LINES = 12;
export const TAB_GROUPING_TAIL_CONCURRENCY = 4;
export const TAB_GROUPING_WAIT_BUDGET_MS = 10_000;
export const TAB_GROUPING_OPEN_EVENT = "mycmux:tab-grouping-open" as const;
export const TAB_GROUPING_NAME_MAX = 20;
/** Columns the suggested plans of the other presets use. */
export const TAB_GROUPING_MAX_COLUMNS = 4;
/** Columns a workspace may have when a plan is checked, edited or applied. */
export const TAB_GROUPING_MAX_APPLY_COLUMNS = 10;
export const TAB_GROUPING_MAX_PANES_PER_COLUMN = 4;
export const TAB_GROUPING_PLAN_MIN = 2;
export const TAB_GROUPING_PLAN_MAX = 3;

export type GroupingStrategy = "kind" | "attribute" | "active_watch" | "main_sessions" | "project" | "role" | "minimal_move" | "mixed";
export type GroupingPresetStrategy = Extract<GroupingStrategy, "active_watch" | "main_sessions" | "attribute">;
export type GroupingPreset = "kind" | "recommended" | GroupingPresetStrategy;
// A new key: whatever was chosen before 0.91.5, the first opening is 「種類ごと」.
export const GROUPING_PRESET_STORAGE_KEY = "mycmux.groupingPreset.v2";

export function readGroupingPreset(): GroupingPreset {
  try {
    const value = typeof localStorage === "undefined" ? null : localStorage.getItem(GROUPING_PRESET_STORAGE_KEY);
    return value === "recommended" || value === "active_watch" || value === "main_sessions" || value === "attribute"
      ? value : "kind";
  } catch {
    return "kind";
  }
}

export function rememberGroupingPreset(preset: GroupingPreset): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(GROUPING_PRESET_STORAGE_KEY, preset);
  } catch {
    // Choosing a preset still works when optional storage is unavailable.
  }
}
export type GroupingDisposition = "reorganize" | "keep";
export type GroupingPaneRole = "mother" | "worker" | "review" | "mixed" | "unspecified";
export type GroupingWarningCode =
  | "LOW_CONFIDENCE"
  | "MIXED_PROJECT"
  | "UNCLEAR_ROLE"
  | "EXISTING_WORKSPACE_CONFLICT";

export type GroupingDestination =
  | { kind: "new_workspace"; proposedName: string; nameEdited?: true }
  /** `autoNamed`: the name the user gave does not follow, even if the new one reads the same. */
  | { kind: "existing_workspace"; workspaceId: string; nameEdited?: true; autoNamed?: true; proposedName?: string }
  | { kind: "current_locations" };

export interface GroupingLayoutPane {
  existingPaneId?: string;
  title: string;
  role: GroupingPaneRole;
  tabIds: string[];
}

export interface GroupingLayoutColumn {
  /** Add rows to the destination column containing this surviving resident pane. */
  existingColumnPaneId?: string;
  panes: GroupingLayoutPane[];
}

export interface GroupingLayout {
  columns: GroupingLayoutColumn[];
}

export interface GroupingWarning {
  code: GroupingWarningCode;
  tabIds: string[];
  message: string;
}

export interface GroupingGroup {
  groupId: string;
  title: string;
  disposition: GroupingDisposition;
  destination: GroupingDestination;
  layout: GroupingLayout | null;
  tabIds: string[];
  adopted: boolean;
}

export interface GroupingPlan {
  /** Registered/user evidence may contain punctuation or English generic words. */
  nameSource?: "evidence";
  /** A fixed-attribute plan preserves the user's existing named desks. */
  preserveNamedWorkspaces?: true;
  planId: string;
  title: string;
  rationale: string;
  strategy: GroupingStrategy;
  groups: GroupingGroup[];
  unassignedTabIds: string[];
  warnings: GroupingWarning[];
  /** Empty launch menus closed in the same step as the move. */
  closeTabIds?: string[];
}

export interface GroupingAttention {
  working: boolean;
  waiting: "input" | "approval" | "question" | "error" | "rate_limited" | null;
  unreadCompletion: boolean;
}

export interface GroupingTab {
  id: string;
  sessionId: string;
  label: string;
  labelSource?: PaneTab["labelSource"];
  displayName?: string;
  agentSessionId?: string;
  sessionTitle?: string | null;
  taskTitle?: string | null;
  historyStatus?: SessionHistoryStatus;
  livenessUnconfirmed?: boolean;
  cwd: string;
  agentKind: string;
  origin?: PaneTab["origin"];
  workspaceId: string;
  workspaceName: string;
  paneId: string;
  column: number;
  lastOutputAt: number | null;
  /** New scans always supply this; older cached scans omit it. */
  attention?: GroupingAttention;
  tail: string[];
}

export interface GroupingLineageCluster {
  clusterId: string;
  tabIds: string[];
}

export interface AnalysisBaselineEntry {
  tabId: string;
  workspaceId: string;
  paneId: string;
  sessionId: string;
}

export interface GroupingScan {
  scannedAt: number;
  tabs: GroupingTab[];
  lineageClusters: GroupingLineageCluster[];
  baseline: AnalysisBaselineEntry[];
  workspaceIds: string[];
  workspaces: Workspace[];
}

export interface GroupingScanSource {
  workspaces: Workspace[];
  metadata: Record<string, PaneMetadata>;
  processMetadata: PtyMetadataSnapshot;
  processMetadataAvailable: boolean;
  lastOutputBySession: SessionOutputSnapshot;
  readTail: (sessionId: string, lines: number) => Promise<string[]>;
  now: number;
  attentionBySession?: Readonly<Record<string, SessionAttention | undefined>>;
  questionsBySession?: Readonly<Record<string, SweepQuestion | undefined>>;
  seenAttentionByTab?: Map<string, string>;
  /**
   * The local instant plan builds a scan from the stores alone, with no IPC, so
   * it cannot know which PTYs are alive. It keeps every terminal tab instead of
   * dropping them all: a dead tab still occupies a pane, and the AI plan that
   * lands afterwards corrects the picture.
   */
  skipLivenessFilter?: boolean;
}

export interface ParseIssue {
  scope: "response" | "plan";
  planId?: string;
  planTitle?: string;
  reason: string;
}

export type ParseGroupingResult =
  | {
    status: "invalid";
    reason: string;
    issues: ParseIssue[];
    raw: string;
    validPlans: GroupingPlan[];
  }
  | {
    status: "ok";
    plans: GroupingPlan[];
    droppedPlans: ParseIssue[];
    comparisonInsufficient: boolean;
    raw: string;
  };

export type StaleCode = "tab_closed" | "session_mismatch" | "tab_moved" | "workspace_missing";

export interface StaleIssue {
  code: StaleCode;
  tabId?: string;
  workspaceId?: string;
  message: string;
}

export interface TabLocation {
  workspaceId: string;
  paneId: string;
  sessionId: string;
}

export interface GroupingExpectedResult {
  tabs: Record<string, TabLocation>;
  movedTabIds: string[];
  keptTabIds: string[];
  unassignedTabIds: string[];
  emptyWorkspaceIds: string[];
  newWorkspaceIds: string[];
  focusWorkspaceId: string | null;
  focusSessionId: string | null;
  focusTabId: string | null;
  splitColumns: Record<string, string[][]>;
  activeTabs: Record<string, { paneId: string; tabId: string; sessionId: string }>;
}

export interface LayoutTransaction {
  workspaces: Workspace[];
  expected: GroupingExpectedResult;
}

export interface GroupingApplyReport {
  moved: Array<{ tabId: string; from: TabLocation; to: TabLocation; label: string }>;
  kept: Array<{ tabId: string; location: TabLocation; label: string }>;
  unassigned: Array<{ tabId: string; location: TabLocation; label: string }>;
  blocked: StaleIssue[];
  errors: string[];
  emptyWorkspaceIds: string[];
  emptyWorkspaceNames: string[];
}


export type TabPreviewKind = "moved" | "kept" | "unassigned" | "untouched";

const STRATEGIES = new Set<GroupingStrategy>(["attribute", "active_watch", "main_sessions", "minimal_move", "project", "role", "mixed"]);
const ROLES = new Set<GroupingPaneRole>(["mother", "worker", "review", "mixed", "unspecified"]);
const WARNING_CODES = new Set<GroupingWarningCode>([
  "LOW_CONFIDENCE",
  "MIXED_PROJECT",
  "UNCLEAR_ROLE",
  "EXISTING_WORKSPACE_CONFLICT",
]);
const GROUPING_NAME_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}A-Za-z0-9０-９ー・々〆〇+\s]/u;
const GROUPING_NAME = new RegExp(`^${GROUPING_NAME_CHAR.source}+$`, "u");
const GENERIC_ENGLISH_WORDS = new Set([
  "fix", "build", "review", "server", "worker", "test", "debug", "update",
  "refactor", "implement", "close", "open", "move", "group", "plan", "mixed",
  "project", "role", "mother", "work", "task", "file", "folder",
]);

function isTerminalTab(tab: PaneTab): boolean {
  return tab.type === undefined || tab.type === "terminal";
}

function isDeadReason(reason: string | null): boolean {
  return reason === "no_live_pty_session";
}

function isDeclared(tab: PaneTab): boolean {
  return tab.lifecycle === "declared";
}

export function isJapaneseGroupingName(value: string, maxLength = TAB_GROUPING_NAME_MAX): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if ([...trimmed].length > maxLength) return false;
  if (!GROUPING_NAME.test(trimmed)) return false;
  const tokens = trimmed.split(/[\s+]+/u).filter(Boolean);
  return !tokens.some((token) => (
    /^[A-Za-z]+$/.test(token) && GENERIC_ENGLISH_WORDS.has(token.toLowerCase())
  ));
}

/**
 * Best-effort conversion of a raw string (a folder name, a tab label) into a
 * name the grouping rules accept. Returns null when nothing usable survives,
 * so callers fall back to their own naming instead of shipping a bad name.
 */
export function sanitizeGroupingName(value: string, maxLength = TAB_GROUPING_NAME_MAX): string | null {
  const spaced = value.replace(/[_\-.\/]+/gu, " ");
  const kept = [...spaced].filter((character) => GROUPING_NAME_CHAR.test(character)).join("");
  const collapsed = kept.replace(/\s+/gu, " ").trim();
  // A folder like "work_hikarista_rika" is a real name carrying one banned
  // generic word. Drop that token rather than the whole candidate, which would
  // otherwise push the caller up to a meaningless parent folder ("example").
  const tokens = collapsed.split(/\s+/u).filter(Boolean);
  const specific = tokens.filter((token) => !(
    /^[A-Za-z]+$/.test(token) && GENERIC_ENGLISH_WORDS.has(token.toLowerCase())
  ));
  const candidate = (specific.length > 0 ? specific : tokens).join(" ");
  const truncated = [...candidate].slice(0, maxLength).join("").trim();
  return isJapaneseGroupingName(truncated, maxLength) ? truncated : null;
}

function cleanedTail(lines: readonly string[]): string[] {
  return lines
    .filter((line) => !isIgnoredPromptDecoration(line))
    .slice(-TAB_GROUPING_TAIL_LINES);
}


export function choosePetForNewWorkspace(): string | undefined {
  return choosePetAssignment(petAssignmentSettings(), useWorkspaceListStore.getState().workspaces.map((workspace) => workspace.pet)).petId;
}

/** Each new group gets its own stable choice; preview never consumes the bag. */
export function petDefaultsForGrouping(
  groups: readonly GroupingGroup[],
  workspaces: readonly Workspace[],
  settings: PetAssignmentSettings,
  seed: string,
): Record<string, { pet?: string }> {
  const keys = groups.filter((group) => group.adopted && group.disposition === "reorganize" && group.destination.kind === "new_workspace").map((group) => group.groupId);
  const plan = planPetAssignments(settings, workspaces.map((workspace) => workspace.pet), keys, petRandomFromSeed(seed));
  return Object.fromEntries(keys.map((key) => [key, { pet: plan.pets[key] }]));
}


export function layoutSignature(workspaces: readonly Workspace[]): string {
  return JSON.stringify(workspaces.map((workspace) => ({
    id: workspace.id,
    name: workspace.name,
    splitColumns: workspace.splitColumns ?? [],
    columnWidths: workspace.columnWidths ?? [],
    rowHeightsPerCol: workspace.rowHeightsPerCol ?? [],
    columnDividerPins: workspace.columnDividerPins ?? [],
    rowDividerPinsPerCol: workspace.rowDividerPinsPerCol ?? [],
    panes: workspace.panes.map((pane) => ({
      id: pane.id,
      tabs: pane.tabs.map((tab) => ({
        id: tab.id,
        sessionId: tab.sessionId,
        label: tab.label ?? "",
      })),
    })),
  })));
}


function tabIndex(workspaces: readonly Workspace[]): Map<string, { workspace: Workspace; pane: Pane; tab: PaneTab }> {
  const result = new Map<string, { workspace: Workspace; pane: Pane; tab: PaneTab }>();
  for (const workspace of workspaces) {
    for (const pane of workspace.panes) {
      for (const tab of pane.tabs) {
        result.set(tab.id, { workspace, pane, tab });
      }
    }
  }
  return result;
}

function groupingPositions(workspaces: readonly Workspace[]) {
  return workspaces.flatMap((workspace) => {
    const panes = new Map(workspace.panes.map((pane) => [pane.id, pane]));
    const columns = reconcileSplitColumnsForPanes(workspace.splitColumns, [...panes.keys()]);
    return columns.flatMap((column, columnIndex) => column.flatMap((paneId, row) => {
      const pane = panes.get(paneId);
      return pane?.tabs.map((tab, index) => ({
        tab, workspaceId: workspace.id, paneId, columnIndex, row, index, front: tab.id === pane.activeTabId,
      })) ?? [];
    }));
  });
}

/**
 * Rebuilding a pane gives it a fresh ID even when all its tabs stay put.
 * A plan by kind keeps the pane of a pinned tab but still lays it out anew.
 */
export function groupingTabMoves(before: readonly Workspace[], after: readonly Workspace[], byKind = false) {
  const previous = new Map(groupingPositions(before).map((item) => [item.tab.id, item]));
  return groupingPositions(after).flatMap((to) => {
    const from = previous.get(to.tab.id);
    if (!from) return [];
    const samePlace = from.columnIndex === to.columnIndex && from.row === to.row;
    if (from.workspaceId === to.workspaceId && ((from.paneId === to.paneId && (!byKind || samePlace))
      || (samePlace && from.index === to.index && from.front === to.front))) return [];
    return [{ from, to }];
  });
}

/** A rename or equalizing the columns can be the only change in a plan by kind. */
export function groupingHasChanges(plan: GroupingPlan, before: readonly Workspace[], transaction: LayoutTransaction): boolean {
  if (transaction.expected.movedTabIds.length || plan.closeTabIds?.length) return true;
  if (plan.strategy !== "kind") return false;
  const uneven = (sizes: readonly number[] = []) => sizes.some((size) => size !== sizes[0]);
  return transaction.workspaces.some((workspace, index) => {
    const old = before[index];
    if (!old || old.id !== workspace.id || old.name !== workspace.name || old.nameSource !== workspace.nameSource) return true;
    return (uneven(old.columnWidths) && !uneven(workspace.columnWidths))
      || Boolean(old.rowHeightsPerCol?.some((sizes, i) => uneven(sizes) && !uneven(workspace.rowHeightsPerCol?.[i])))
      || Boolean(old.splitColumns?.some((column, i) => column.length !== workspace.splitColumns?.[i]?.length))
      || workspace.panes.some((pane, i) => old.panes[i]?.label !== pane.label);
  });
}

export function findTabLocation(workspaces: readonly Workspace[], tabId: string): TabLocation | null {
  for (const workspace of workspaces) {
    for (const pane of workspace.panes) {
      const tab = pane.tabs.find((candidate) => candidate.id === tabId);
      if (tab) {
        return { workspaceId: workspace.id, paneId: pane.id, sessionId: tab.sessionId };
      }
    }
  }
  return null;
}


function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function lineageClustersFromTabs(tabs: readonly GroupingTab[]): GroupingLineageCluster[] {
  const parent = new Map<string, string>();
  const ensure = (id: string): string => {
    if (!parent.has(id)) parent.set(id, id);
    return id;
  };
  const find = (id: string): string => {
    ensure(id);
    const current = parent.get(id) ?? id;
    if (current !== id) {
      const root = find(current);
      parent.set(id, root);
      return root;
    }
    return id;
  };
  const union = (left: string, right: string) => {
    const a = find(left);
    const b = find(right);
    if (a !== b) parent.set(a, b);
  };

  const liveIds = new Set(tabs.map((tab) => tab.id));
  for (const tab of tabs) {
    ensure(tab.id);
    const parentTabId = tab.origin?.kind === "agent" ? tab.origin.parentTabId : undefined;
    if (parentTabId && liveIds.has(parentTabId)) union(tab.id, parentTabId);
  }

  const groups = new Map<string, string[]>();
  for (const tab of tabs) {
    const root = find(tab.id);
    const list = groups.get(root) ?? [];
    list.push(tab.id);
    groups.set(root, list);
  }

  return [...groups.values()]
    .map((tabIds) => [...tabIds].sort())
    .filter((tabIds) => tabIds.length > 1)
    .sort((left, right) => left[0].localeCompare(right[0]))
    .map((tabIds, index) => ({
      clusterId: `lineage-${index + 1}`,
      tabIds,
    }));
}

async function loadDefaultGroupingSource(now = Date.now()): Promise<GroupingScanSource> {
  const [stores, ipc, attention, questions] = await Promise.all([
    import("../../stores/workspaceStore"),
    import("../../lib/ipc"),
    import("../../stores/sessionAttentionStore"),
    import("../../stores/askQuestionStore"),
  ]);
  let processMetadata: PtyMetadataSnapshot = {};
  let processMetadataAvailable = true;
  try {
    processMetadata = await ipc.getPtyMetadataSnapshot();
  } catch {
    processMetadataAvailable = false;
  }
  let lastOutputBySession: SessionOutputSnapshot = {};
  try {
    lastOutputBySession = await ipc.getSessionOutputSnapshot();
  } catch {
    // Activity timestamps are optional for grouping.
  }
  return {
    workspaces: stores.useWorkspaceListStore.getState().workspaces,
    metadata: stores.usePaneMetadataStore.getState().metadata,
    processMetadata,
    processMetadataAvailable,
    lastOutputBySession,
    attentionBySession: attention.useSessionAttentionStore.getState().attentionBySession,
    seenAttentionByTab: attention.useSessionAttentionStore.getState().seenAttentionByTab,
    questionsBySession: questions.useAskQuestionStore.getState().bySession,
    readTail: async () => [],
    now,
  };
}

export async function scanGroupingContext(
  providedSource?: GroupingScanSource,
): Promise<GroupingScan> {
  const source = providedSource ?? await loadDefaultGroupingSource();
  const tabs: GroupingTab[] = [];
  const seenAttentionByTab = source.seenAttentionByTab ?? new Map<string, string>();

  for (const workspace of source.workspaces) {
    const paneById = new Map(workspace.panes.map((pane) => [pane.id, pane]));
    const columns = reconcileSplitColumnsForPanes(
      workspace.splitColumns,
      workspace.panes.map((pane) => pane.id),
    );
    for (const [columnIndex, paneIds] of columns.entries()) {
      for (const paneId of paneIds) {
        const pane = paneById.get(paneId);
        if (!pane) continue;
        for (const tab of pane.tabs) {
          if (!isTerminalTab(tab) || isDeclared(tab)) continue;
          const reason = processStatusReasonForTab(
            tab.type,
            source.processMetadata[tab.sessionId],
            source.processMetadataAvailable,
          );
          if (!source.skipLivenessFilter && isDeadReason(reason)) continue;
          const metadata = source.metadata[tab.sessionId];
          const process = source.processMetadata[tab.sessionId];
          const nativeConversationKind = normalizeDisplayAgentKind(process?.agent_kind);
          // A trusted claude-codex conversation observed as claude is still claude-codex,
          // as in applyPtyMetadata; the naming binding check compares against that.
          const liveKind = normalizeDisplayAgentKind(process?.live_agent_kind);
          const nativeKind = process?.agent_session_trusted === true && nativeConversationKind === "claude-codex" && liveKind === "claude"
            ? nativeConversationKind : liveKind ?? nativeConversationKind;
          const storedKind = normalizeDisplayAgentKind(metadata?.agentKind);
          const tabKind = resolveDisplayAgentKind(tab.agentKind, tab.commandArgv, tab.launchEnv?.MYCMUX_LAUNCH_TARGET)
            ?? normalizeDisplayAgentKind(tab.launchEnv?.MYCMUX_AGENT_KIND ?? tab.launchEnv?.MYCMUX_RESUME);
          const agentKind = nativeKind ?? storedKind ?? tabKind ?? "";
          const matchingId = (kind: string | null, id: string | undefined, legacy: string | undefined) =>
            kind === agentKind ? id?.trim() || ((kind === "claude" || kind === "claude-codex") ? legacy?.trim() : undefined) : undefined;
          const agentSessionId = nativeKind ? matchingId(nativeConversationKind, process?.agent_session_id, process?.claude_session_id)
            : storedKind ? matchingId(storedKind, metadata?.agentSessionId, metadata?.claudeSessionId)
            : matchingId(tabKind, tab.agentSessionId, tab.claudeSessionId);
          const attention = source.attentionBySession?.[tab.sessionId];
          const question = source.questionsBySession?.[tab.sessionId];
          // The seat decides; the older values only cover a conversation not decided yet.
          const seat = attention?.seat;
          const kind = !seat ? attention?.kind
            : seat.kind === "needs_answer" ? (seat.ask?.kind === "approval" ? "approval" : "input")
              : seat.kind === "limit" ? "rate_limited"
                : seat.kind === "error" || seat.kind === "cut" ? "error" : null;
          const waiting: GroupingAttention["waiting"] = hasFallbackQuestion(seat, question)
            ? "question"
            : kind === "input" || kind === "approval" || kind === "error" || kind === "rate_limited" ? kind : null;
          tabs.push({
            id: tab.id,
            sessionId: tab.sessionId,
            label: tab.label ?? "",
            labelSource: tab.labelSource,
            displayName: tab.displayName,
            agentSessionId,
            cwd: process?.cwd?.trim() || metadata?.cwd?.trim() || tab.cwd || pane.cwd || "",
            agentKind,
            livenessUnconfirmed: reason === "snapshot_unavailable",
            origin: tab.origin,
            workspaceId: workspace.id,
            workspaceName: workspace.name,
            paneId: pane.id,
            column: columnIndex + 1,
            lastOutputAt: source.lastOutputBySession[tab.sessionId] ?? null,
            attention: {
              working: seat ? isSeatRunning(seat) : attention?.uiState === "working" || metadata?.agentStatus === "working",
              waiting,
              // The same unread-completion predicate used by agent dormancy.
              unreadCompletion: attentionCategory(tab.id, attention, seenAttentionByTab) === "done",
            },
            tail: [],
          });
        }
      }
    }
  }

  // Collect positions before awaiting IPC; completion order must not reorder panes.
  let nextTail = 0;
  await Promise.all(Array.from(
    { length: Math.min(TAB_GROUPING_TAIL_CONCURRENCY, tabs.length) },
    async () => {
      while (nextTail < tabs.length) {
        const tab = tabs[nextTail++];
        try {
          tab.tail = cleanedTail(await source.readTail(tab.sessionId, TAB_GROUPING_TAIL_LINES));
        } catch {
          tab.tail = [];
        }
      }
    },
  ));

  return {
    scannedAt: source.now,
    tabs,
    lineageClusters: lineageClustersFromTabs(tabs),
    baseline: tabs.map((tab) => ({
      tabId: tab.id,
      workspaceId: tab.workspaceId,
      paneId: tab.paneId,
      sessionId: tab.sessionId,
    })),
    workspaceIds: source.workspaces.map((workspace) => workspace.id),
    workspaces: source.workspaces,
  };
}

export function groupingPromptPayload(scan: GroupingScan, requestedStrategy?: GroupingStrategy) {
  return {
    ...(requestedStrategy ? { requested_strategy: requestedStrategy } : {}),
    tabs: scan.tabs.map((tab) => ({
      id: tab.id,
      sessionId: tab.sessionId,
      label: tab.label,
      labelSource: tab.labelSource ?? "user",
      cwd: tab.cwd,
      agentKind: tab.agentKind,
      origin: tab.origin ?? { kind: "human" },
      workspaceId: tab.workspaceId,
      workspaceName: tab.workspaceName,
      paneId: tab.paneId,
      column: tab.column,
      lastOutputAt: tab.lastOutputAt,
      attention: tab.attention ?? { working: false, waiting: null, unreadCompletion: false },
      tail: tab.tail.slice(-TAB_GROUPING_TAIL_LINES),
    })),
    workspaces: scan.workspaces.map((workspace) => ({
      id: workspace.id,
      name: workspace.name,
      paneIds: workspace.panes.map((pane) => pane.id),
    })),
    lineageClusters: scan.lineageClusters,
  };
}

export interface GroupingPromptReferences {
  tabIds: ReadonlyMap<string, string>;
  workspaceIds: ReadonlyMap<string, string>;
}

/** Request-local references reduce generation work; persistent IDs never change. */
function groupingPromptRequest(scan: GroupingScan, requestedStrategy?: GroupingStrategy) {
  const payload = groupingPromptPayload(scan, requestedStrategy);
  const shortIds = (ids: string[], prefix: string) => {
    const reserved = new Set(ids);
    const result = new Map<string, string>();
    let next = 1;
    for (const id of ids) {
      if (result.has(id)) continue;
      let short: string;
      do { short = `@${prefix}${next++}`; } while (reserved.has(short));
      result.set(id, short);
    }
    return result;
  };
  const tabIds = shortIds(scan.tabs.map((tab) => tab.id), "t");
  const workspaceIds = shortIds(scan.workspaceIds, "w");
  const paneIds = shortIds([
    ...scan.workspaces.flatMap((workspace) => workspace.panes.map((pane) => pane.id)),
    ...scan.tabs.map((tab) => tab.paneId),
  ], "p");
  const reverse = (map: Map<string, string>) => new Map([...map].map(([id, short]) => [short, id]));
  return {
    references: { tabIds: reverse(tabIds), workspaceIds: reverse(workspaceIds) },
    payload: {
      ...(payload.requested_strategy ? { requested_strategy: payload.requested_strategy } : {}),
      tabs: payload.tabs.map(({ sessionId: _sessionId, ...tab }) => ({
        ...tab,
        id: tabIds.get(tab.id),
        workspaceId: workspaceIds.get(tab.workspaceId),
        paneId: paneIds.get(tab.paneId),
        origin: tab.origin.kind === "agent" ? {
          ...tab.origin,
          parentTabId: tab.origin.parentTabId ? tabIds.get(tab.origin.parentTabId) : undefined,
        } : tab.origin,
      })),
      workspaces: payload.workspaces.map((workspace) => ({
        ...workspace,
        id: workspaceIds.get(workspace.id),
        paneIds: workspace.paneIds.map((id) => paneIds.get(id)),
      })),
      lineageClusters: payload.lineageClusters.map((cluster) => ({
        ...cluster,
        tabIds: cluster.tabIds.map((id) => tabIds.get(id)),
      })),
    },
  };
}

/** Restore only identity fields; titles and prose are never rewritten. */
function restoreGroupingReferences(value: unknown, references: GroupingPromptReferences): void {
  if (!isObject(value) || !Array.isArray(value.plans)) return;
  const restoreIds = (owner: Record<string, unknown>, key: string) => {
    const ids = owner[key];
    if (Array.isArray(ids)) {
      owner[key] = ids.map((id) => typeof id === "string" ? references.tabIds.get(id.trim()) ?? id : id);
    }
  };
  for (const plan of value.plans) {
    if (!isObject(plan)) continue;
    restoreIds(plan, "unassignedTabIds");
    if (Array.isArray(plan.warnings)) {
      for (const warning of plan.warnings) if (isObject(warning)) restoreIds(warning, "tabIds");
    }
    if (!Array.isArray(plan.groups)) continue;
    for (const group of plan.groups) {
      if (!isObject(group)) continue;
      restoreIds(group, "tabIds");
      const destination = group.destination;
      if (isObject(destination) && destination.kind === "existing_workspace"
        && typeof destination.workspaceId === "string") {
        destination.workspaceId = references.workspaceIds.get(destination.workspaceId.trim()) ?? destination.workspaceId;
      }
      const layout = group.layout;
      if (!isObject(layout) || !Array.isArray(layout.columns)) continue;
      for (const column of layout.columns) {
        if (!isObject(column) || !Array.isArray(column.panes)) continue;
        for (const pane of column.panes) if (isObject(pane)) restoreIds(pane, "tabIds");
      }
    }
  }
}

/** Shared by the full-plan prompt and the evidence judge's request state. */
export function groupingStrategyInstructions(requestedStrategy?: GroupingStrategy): string[] {
  return [
    "active_watch（稼働中だけ）は、次の返事待ちが出るまで見張るタブだけをまとめます。attention.working、attention.waiting（input / approval / question / error / rate_limited）、attention.unreadCompletion、直近5分の lastOutputAt のいずれかに該当するタブが対象です。",
    "active_watch は待ち（input / approval / question）→作業中→error / rate_limited→直近の出力の順で最大16本を「稼働中」へまとめ、ほかは keep にします。",
    "main_sessions（メインだけ）は、いま主に相手にしている2〜3本だけをまとめます。こちらの返事待ち（input / approval / question）、origin.kind=human、根拠のある母艦の役割、lastOutputAt の新しさの順に上位3本（1本しかなければ1本）を「メイン」へまとめ、ほかは keep にします。同点は現在のワークスペース順・columns の順を守ります。",
    "この2つの切り口では系譜や案件より対象条件を優先します。3〜8タブ・エラー隔離・親子だけの行分割の規則は適用せず、再配置の1グループに最大4つの columns 要素、各要素に最大4つの表示場所で見渡せる配置にしてください。",
    "新規名は「稼働中」「メイン」の固定語です。同名ワークスペースがあれば existing_workspace に合流し、番号を付けたワークスペースを増やさないでください。",
    ...(requestedStrategy ? [`requested_strategy=${requestedStrategy} が指定されています。1本目の案は必ずこの strategy で返し、残りは切り口の異なる案にしてください。`] : []),
  ];
}

export function buildGroupingPrompt(
  scan: GroupingScan,
  payload: unknown = groupingPromptPayload(scan),
  feedback: ParseIssue[] = [],
): string {
  const requestedStrategy = isObject(payload) && typeof payload.requested_strategy === "string"
    && STRATEGIES.has(payload.requested_strategy as GroupingStrategy)
    ? payload.requested_strategy as GroupingStrategy : undefined;
  return [
    "次の全ワークスペースの生きているターミナルタブを、案件・役割ごとに再配置するプランを2〜3件作ってください。",
    "切り口の異なる案を並べてください。strategy は active_watch / main_sessions / minimal_move / project / role / mixed のいずれかです。",
    "タブは閉じません。PTY も殺しません。ワークスペース内のタブの配置だけを設計してください。",
    "origin.parentTabId でつながる系譜クラスタは、特別な理由がなければ同じグループに残してください。",
    "ワークスペースは案件の厳密な境界ではなく、見渡す場所です。1案件=1ワークスペースに機械的に割らないでください。",
    "1つのタブを2つ以上のグループに入れないでください。系譜クラスタを分けたくなったときも、どちらか一方のグループにだけ入れてください。",
    "ただし性質の違うタブを同じワークスペースに混ぜないでください。起動失敗・エラー・要対応のタブは、正常に動いているタブとは別のワークスペースへ隔離してください。隔離用のワークスペースは1〜2タブでも構いません。",
    "1ワークスペースは3〜8タブにしてください。3タブ未満のグループを作らないでください（隔離用ワークスペースだけが例外です）。3タブに満たない案件は、性質の近い他の小案件と同じワークスペースへまとめ、表示場所を分け、グループ名は「国語課+雑務」のように両方を書いてください。大きな案件だけ独立したワークスペースにしてください。",
    "どのグループにも収まらないタブは、省略せず unassignedTabIds に入れてください。サイズを整えるためにタブを落とすことは禁止です。",
    "どの strategy の案も、この見やすいサイズを守ってください。",
    "layout.columns の各要素で表示場所を分けます。1つの要素の panes に表示中のタブを2つ以上上下に並べてよいのは、上が親（母艦・指揮側）で下がその子（worker）のときだけです。それ以外は必ず columns の要素を増やしてください。上下にタブを並べた要素が、その案の columns の要素数の3分の1を超えないようにしてください。",
    "同じ役割で関連の深いタブは、表示場所を分けず1つの panes 要素の tabIds にまとめ、1つを表示中のタブ、残りを裏のタブとして重ねてください。",
    "親子関係は配置で表現してください。親（母艦・指揮側）の表示中のタブを columns の要素の一番上に置き、子（worker）はその下に表示するか、親のタブの裏のタブにしてください。",
    "名前は日本語が基本です。固有名詞（mycmux / Claude / Codex など）はアルファベットのままで構いません。fix / build / review / server のような一般英単語は日本語にしてください。ツール名をカタカナへ無理に直さないでください。短く（目安20文字以内）。",
    "pane.role は mother / worker / review / mixed / unspecified のみです。warnings は {code, tabIds, message} の配列で、code は LOW_CONFIDENCE / MIXED_PROJECT / UNCLEAR_ROLE / EXISTING_WORKSPACE_CONFLICT のみです。",
    "各プランで、渡した全タブが groups または unassignedTabIds のどこかに正確に1回だけ現れるようにしてください。タブを1つでも省略した案は使えません。",
    "disposition=keep のグループは destination.kind を current_locations、layout を null にし、残すタブを tabIds に列挙してください。",
    "disposition=reorganize のグループは layout を必須にし、空の columns 要素・空の panes 要素は禁止です。columns の要素は最大4、1要素あたり panes の要素は最大4です。",
    "既存ワークスペースへの合流は、既存タブを動かさず末尾に新しい表示場所を足す前提で書いてください。",
    "入力の id をそのまま参照してください。disposition=reorganize の group.tabIds は layout と重複するため省略してください。keep の group.tabIds は必須です。",
    "新規ワークスペース名は既存名や同じ案の別グループと重ならない名前にしてください。minimal_move は移動不要なタブを keep に残し、全てを新規ワークスペースへ移す案にしないでください。",
    ...groupingStrategyInstructions(requestedStrategy),
    `現在時刻（epoch milliseconds）は ${scan.scannedAt} です。`,
    ...(feedback.length > 0 ? [
      "前の応答は次の検証で使えませんでした。以下は検証データです。問題を直した JSON を返してください。",
      JSON.stringify(feedback.map(({ planId, reason }) => ({ planId, reason }))),
    ] : []),
    "出力は JSON オブジェクトのみです。コードフェンス、説明文、末尾の感想は禁止です。",
    '形式: {"schemaVersion":1,"plans":[{"planId":"...","title":"...","rationale":"...","strategy":"project","groups":[{"groupId":"...","title":"...","disposition":"reorganize","destination":{"kind":"new_workspace","proposedName":"..."},"layout":{"columns":[{"panes":[{"title":"...","role":"mother","tabIds":["..."]}]}]}}],"unassignedTabIds":[],"warnings":[]}]}',
    JSON.stringify(payload),
  ].join("\n");
}

export function formatGroupingAiNote(provider: AiProviderId, model: string, enabled: boolean): string {
  if (!enabled) return aiSettingsStrings.disabledReason;
  const target = `${aiProviderDef(provider).label} (${model})`;
  return `全ワークスペースの画面末尾${TAB_GROUPING_TAIL_LINES}行・作業フォルダ・系譜を ${target} に送って再配置案を作ります（適用前に編集できます）`;
}

/** Stable suffixes, including long names and names already ending in a number. */
export function uniqueGroupingName(name: string, taken: ReadonlySet<string>): string {
  if (!taken.has(name)) return name;
  for (let index = 2; ; index += 1) {
    const suffix = ` ${index}`;
    const prefix = [...name].slice(0, TAB_GROUPING_NAME_MAX - suffix.length).join("").trimEnd();
    const candidate = sanitizeGroupingName(prefix + suffix) ?? `作業${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

function uniqueStrings(values: readonly string[], label: string): string | null {
  const seen = new Set<string>();
  for (const value of values) {
    if (!value.trim()) return `${label}が空です`;
    if (seen.has(value)) return `${label}が重複しています: ${value}`;
    seen.add(value);
  }
  return null;
}

function flattenLayoutTabIds(layout: GroupingLayout): string[] {
  return layout.columns.flatMap((column) => column.panes.flatMap((pane) => pane.tabIds));
}

function validEvidenceName(value: string): boolean {
  return Boolean(value.trim()) && [...value].length <= TAB_GROUPING_NAME_MAX
    && !/[\u0000-\u001f\u007f]/.test(value) && isWellFormedUnicode(value);
}

function parseDestination(value: unknown, validName = isJapaneseGroupingName): GroupingDestination | string {
  if (!isObject(value) || typeof value.kind !== "string") return "destination が不正です";
  if (value.kind === "new_workspace") {
    const proposedName = asString(value.proposedName)?.trim() ?? "";
    if (!validName(proposedName)) return "新ワークスペース名が不正です";
    return { kind: "new_workspace", proposedName };
  }
  if (value.kind === "existing_workspace") {
    const workspaceId = asString(value.workspaceId)?.trim() ?? "";
    if (!workspaceId) return "existing_workspace の workspaceId が空です";
    return { kind: "existing_workspace", workspaceId };
  }
  if (value.kind === "current_locations") return { kind: "current_locations" };
  return `未知の destination.kind: ${value.kind}`;
}

function parseLayout(value: unknown): GroupingLayout | string {
  if (!isObject(value) || !Array.isArray(value.columns)) return "layout.columns が配列ではありません";
  if (value.columns.length === 0) return "空の列は禁止です";
  if (value.columns.length > TAB_GROUPING_MAX_COLUMNS) return "列数が上限を超えています";
  const columns: GroupingLayoutColumn[] = [];
  for (const columnValue of value.columns) {
    if (!isObject(columnValue) || !Array.isArray(columnValue.panes)) return "layout の列が不正です";
    if (columnValue.existingColumnPaneId !== undefined && (typeof columnValue.existingColumnPaneId !== "string" || !columnValue.existingColumnPaneId.trim())) return "既存列の表示場所が不正です";
    if (columnValue.panes.length === 0) return "空の列は禁止です";
    if (columnValue.panes.length > TAB_GROUPING_MAX_PANES_PER_COLUMN) return "上下に表示するタブの数が上限を超えています";
    const panes: GroupingLayoutPane[] = [];
    for (const paneValue of columnValue.panes) {
      if (!isObject(paneValue)) return "タブの表示場所が不正です";
      const title = asString(paneValue.title)?.trim() ?? "";
      if (!title || [...title].length > 20 || /[\x00-\x1f]/.test(title) || !isWellFormedUnicode(title)) return "表示中のタブの予備名が不正です";
      if (paneValue.existingPaneId !== undefined && (typeof paneValue.existingPaneId !== "string" || !paneValue.existingPaneId.trim())) return "existingPaneId が不正です";
      if (typeof paneValue.role !== "string" || !ROLES.has(paneValue.role as GroupingPaneRole)) {
        return "pane.role が不正です";
      }
      if (!Array.isArray(paneValue.tabIds) || paneValue.tabIds.length === 0) return "タブのない表示場所は禁止です";
      if (paneValue.tabIds.some((id) => typeof id !== "string" || !id.trim())) return "pane.tabIds が不正です";
      panes.push({
        title,
        role: paneValue.role as GroupingPaneRole,
        ...(typeof paneValue.existingPaneId === "string" ? { existingPaneId: paneValue.existingPaneId } : {}),
        tabIds: paneValue.tabIds.map((id) => String(id).trim()),
      });
    }
    columns.push({ panes, ...(typeof columnValue.existingColumnPaneId === "string" ? { existingColumnPaneId: columnValue.existingColumnPaneId } : {}) });
  }
  return { columns };
}

function parseWarnings(value: unknown, allowedTabIds: ReadonlySet<string>): GroupingWarning[] | string {
  if (!Array.isArray(value)) return "warnings が配列ではありません";
  const warnings: GroupingWarning[] = [];
  for (const entry of value) {
    if (!isObject(entry)) return "warning が不正です";
    if (typeof entry.code !== "string" || !WARNING_CODES.has(entry.code as GroupingWarningCode)) {
      return "warning.code が不正です";
    }
    if (typeof entry.message !== "string") return "warning.message が不正です";
    if (!Array.isArray(entry.tabIds) || entry.tabIds.some((id) => typeof id !== "string")) {
      return "warning.tabIds が不正です";
    }
    const tabIds = entry.tabIds.map((id) => id.trim());
    if (tabIds.some((id) => !allowedTabIds.has(id))) return "warning が未知のタブを参照しています";
    warnings.push({
      code: entry.code as GroupingWarningCode,
      tabIds,
      message: entry.message,
    });
  }
  return warnings;
}

function isWellFormedUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      if (index + 1 >= value.length) return false;
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      index += 1;
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function parseGroup(
  value: unknown,
  allowedTabIds: ReadonlySet<string>,
  existingWorkspaceIds: ReadonlySet<string>,
  validName = isJapaneseGroupingName,
): GroupingGroup | string {
  if (!isObject(value)) return "group が不正です";
  const groupId = asString(value.groupId)?.trim() ?? "";
  const title = asString(value.title)?.trim() ?? "";
  if (!groupId) return "groupId が空です";
  if (!isWellFormedUnicode(groupId)) return "groupId の Unicode が不正です";
  if (!validName(title)) return "グループ名が不正です";
  if (value.disposition !== "reorganize" && value.disposition !== "keep") return "disposition が不正です";
  const destination = parseDestination(value.destination, validName);
  if (typeof destination === "string") return destination;

  if (value.disposition === "keep") {
    if (destination.kind !== "current_locations") return "keep グループは current_locations である必要があります";
    if (value.layout !== null) return "keep グループの layout は null である必要があります";
    if (!Array.isArray(value.tabIds) || value.tabIds.length === 0) return "keep グループの tabIds が空です";
    if (value.tabIds.some((id) => typeof id !== "string" || !id.trim())) return "keep グループの tabIds が不正です";
    const tabIds = value.tabIds.map((id) => id.trim());
    if (tabIds.some((id) => !allowedTabIds.has(id))) return "keep グループが未知のタブを含みます";
    return {
      groupId,
      title,
      disposition: "keep",
      destination,
      layout: null,
      tabIds,
      adopted: true,
    };
  }

  if (destination.kind === "current_locations") return "reorganize グループに current_locations は使えません";
  if (destination.kind === "existing_workspace" && !existingWorkspaceIds.has(destination.workspaceId)) {
    return "存在しないワークスペースへの合流です";
  }
  const layout = parseLayout(value.layout);
  if (typeof layout === "string") return layout;
  if (destination.kind !== "existing_workspace" && layout.columns.some(c => c.existingColumnPaneId || c.panes.some(p => p.existingPaneId))) return "既存の表示場所への追加先が不正です";
  const tabIds = flattenLayoutTabIds(layout);
  if (tabIds.some((id) => !allowedTabIds.has(id))) return "layout が未知のタブを含みます";
  if (value.tabIds !== undefined) {
    if (!Array.isArray(value.tabIds) || value.tabIds.some((id) => typeof id !== "string" || !id.trim())) {
      return "group.tabIds が不正です";
    }
    const explicit = value.tabIds.map((id) => id.trim());
    if ([...explicit].sort().join("\0") !== [...tabIds].sort().join("\0")) {
      return "group.tabIds と layout のタブが一致しません";
    }
  }
  return {
    groupId,
    title,
    disposition: "reorganize",
    destination,
    layout,
    tabIds,
    adopted: true,
  };
}

function parsePlan(
  value: unknown,
  allowedTabIds: ReadonlySet<string>,
  existingWorkspaceIds: ReadonlySet<string>,
  existingWorkspaceNames: ReadonlySet<string>,
): GroupingPlan | string {
  if (!isObject(value)) return "plan が不正です";
  const planId = asString(value.planId)?.trim() ?? "";
  const title = asString(value.title)?.trim() ?? "";
  if (typeof value.rationale !== "string") return "rationale が不正です";
  const rationale = value.rationale;
  if (!planId) return "planId が空です";
  if (!isJapaneseGroupingName(title)) return "プラン名が不正です";
  if (typeof value.strategy !== "string" || !STRATEGIES.has(value.strategy as GroupingStrategy)) {
    return "strategy が不正です";
  }
  if (!Array.isArray(value.groups) || value.groups.length === 0) return "groups が空です";
  const groups: GroupingGroup[] = [];
  for (const groupValue of value.groups) {
    const group = parseGroup(groupValue, allowedTabIds, existingWorkspaceIds,
      value.nameSource === "evidence" ? validEvidenceName : isJapaneseGroupingName);
    if (typeof group === "string") return `グループ「${isObject(groupValue) ? asString(groupValue.title) ?? "" : ""}」: ${group}`;
    groups.push(group);
  }
  const groupIdError = uniqueStrings(groups.map((group) => group.groupId), "groupId");
  if (groupIdError) return groupIdError;
  const newNames = groups.flatMap((group) => (
    group.destination.kind === "new_workspace" ? [group.destination.proposedName] : []
  ));

  if (!Array.isArray(value.unassignedTabIds)) return "unassignedTabIds が配列ではありません";
  if (value.unassignedTabIds.some((id) => typeof id !== "string" || !id.trim())) {
    return "unassignedTabIds が不正です";
  }
  const unassignedTabIds = value.unassignedTabIds.map((id) => id.trim());
  if (unassignedTabIds.some((id) => !allowedTabIds.has(id))) return "unassignedTabIds が未知のタブを含みます";

  const appearances = new Map<string, number>();
  const note = (id: string) => appearances.set(id, (appearances.get(id) ?? 0) + 1);
  for (const group of groups) group.tabIds.forEach(note);
  unassignedTabIds.forEach(note);
  // A tab named twice is unusable: the two groups disagree about where it goes
  // and nothing here can pick a winner. A tab named *no* times is a different
  // story -- the answer for it is already "stay where you are", which is what
  // unassigned means. Judges drop a tab now and then, and throwing the whole
  // plan away for that costs the operator the entire wait for an answer.
  const missing: string[] = [];
  for (const id of allowedTabIds) {
    const count = appearances.get(id) ?? 0;
    if (count > 1) return `タブ ${id} の出現回数が1ではありません`;
    if (count === 0) missing.push(id);
  }
  unassignedTabIds.push(...missing);
  for (const id of appearances.keys()) {
    if (!allowedTabIds.has(id)) return `未知のタブ ${id}`;
  }

  const warnings = parseWarnings(value.warnings, allowedTabIds);
  if (typeof warnings === "string") return warnings;
  if (missing.length > 0) {
    warnings.push({
      code: "LOW_CONFIDENCE",
      tabIds: missing,
      message: `案に含まれなかった${missing.length}タブは、現在の場所に残します。`,
    });
  }

  // Naming is cosmetic: resolve collisions without guessing a different destination.
  // Reserve all original proposals so an early suffix cannot steal a later name.
  const reservedNames = new Set([...existingWorkspaceNames, ...newNames]);
  const usedNames = new Set(existingWorkspaceNames);
  for (const group of groups) {
    if (group.destination.kind !== "new_workspace") continue;
    const original = group.destination.proposedName;
    const name = usedNames.has(original) ? uniqueGroupingName(original, reservedNames) : original;
    usedNames.add(name);
    reservedNames.add(name);
    if (name === original) continue;
    group.destination = { kind: "new_workspace", proposedName: name };
    warnings.push({
      code: "EXISTING_WORKSPACE_CONFLICT",
      tabIds: [...group.tabIds],
      message: `新ワークスペース名「${original}」は同名があるため「${name}」に変更しました。`,
    });
  }

  return {
    ...(value.nameSource === "evidence" ? { nameSource: "evidence" as const } : {}),
    planId,
    title,
    rationale,
    strategy: value.strategy as GroupingStrategy,
    groups,
    unassignedTabIds,
    warnings,
  };
}

export function parseGroupingOutput(
  raw: string,
  allowedTabIds: Iterable<string>,
  existingWorkspaceIds: Iterable<string>,
  existingWorkspaceNames: Iterable<string> = [],
  references?: GroupingPromptReferences,
  trustedLocalPlans?: readonly GroupingPlan[],
): ParseGroupingResult {
  const trimmed = raw.trim();
  const allowed = new Set([...allowedTabIds]);
  const workspaceIds = new Set([...existingWorkspaceIds]);
  const workspaceNames = new Set([...existingWorkspaceNames]);
  const issues: ParseIssue[] = [];
  const fail = (reason: string, extra: ParseIssue[] = []): ParseGroupingResult => ({
    status: "invalid",
    reason,
    issues: [{ scope: "response", reason }, ...extra],
    raw,
    validPlans: [],
  });

  if (!trimmed) return fail("空の応答です");
  if (trimmed.startsWith("```") || trimmed.includes("\n```")) return fail("コードフェンスは禁止です");

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
    if (references) restoreGroupingReferences(parsed, references);
  } catch {
    return fail("JSON として解釈できません");
  }
  if (!isObject(parsed)) return fail("トップレベルがオブジェクトではありません");
  if (parsed.schemaVersion !== 1) return fail("schemaVersion が 1 ではありません");
  if (!Array.isArray(parsed.plans)) return fail("plans が配列ではありません");
  if (parsed.plans.length < 1 || parsed.plans.length > TAB_GROUPING_PLAN_MAX) {
    return fail(`plans は1〜${TAB_GROUPING_PLAN_MAX}件である必要があります`);
  }

  const validPlans: GroupingPlan[] = [];
  const seenPlanIds = new Set<string>();
  for (const planValue of parsed.plans) {
    const plan = parsePlan(planValue, allowed, workspaceIds, workspaceNames);
    if (typeof plan === "string") {
      issues.push({
        scope: "plan",
        planId: isObject(planValue) ? asString(planValue.planId) ?? undefined : undefined,
        planTitle: isObject(planValue) ? asString(planValue.title) ?? undefined : undefined,
        reason: plan,
      });
      continue;
    }
    if (seenPlanIds.has(plan.planId)) {
      issues.push({ scope: "plan", planId: plan.planId, reason: "planId が重複しています" });
      continue;
    }
    seenPlanIds.add(plan.planId);
    // Model JSON cannot assert ownership. Only a matching locally authored
    // destination can restore it after serialization; references stay separate.
    const local = trustedLocalPlans?.find(candidate => candidate.planId === plan.planId);
    for (const group of plan.groups) {
      const destination = group.destination;
      const trusted = local?.groups.find(candidate => candidate.groupId === group.groupId)?.destination;
      if (!trusted || trusted.kind === "current_locations" || !trusted.nameEdited) continue;
      if ((destination.kind === "new_workspace" && trusted.kind === "new_workspace"
        && destination.proposedName === trusted.proposedName)
        || (destination.kind === "existing_workspace" && trusted.kind === "existing_workspace"
          && destination.workspaceId === trusted.workspaceId)) {
        group.destination = structuredClone(trusted);
      }
    }
    validPlans.push(plan);
  }

  if (validPlans.length === 0) {
    return fail("有効なプランがありません", issues);
  }
  return {
    status: "ok",
    plans: validPlans,
    droppedPlans: issues,
    comparisonInsufficient: validPlans.length < TAB_GROUPING_PLAN_MIN,
    raw,
  };
}

export function clonePlanForEdit(plan: GroupingPlan): GroupingPlan {
  return structuredClone(plan);
}

export function defaultLayoutForTabs(tabIds: readonly string[], title: string): GroupingLayout {
  return {
    columns: [{
      panes: [{
        title,
        role: "unspecified",
        tabIds: [...tabIds],
      }],
    }],
  };
}

export function reassignTabs(
  plan: GroupingPlan,
  tabIds: readonly string[],
  target: { kind: "group"; groupId: string; paneTitle?: string } | { kind: "unassigned" },
): GroupingPlan {
  const moving = new Set(tabIds);
  const strip = (ids: string[]) => ids.filter((id) => !moving.has(id));
  const groups = plan.groups.map((group) => {
    const nextTabIds = strip(group.tabIds);
    if (!group.layout) return { ...group, tabIds: nextTabIds };
    return {
      ...group,
      tabIds: nextTabIds,
      layout: {
        columns: group.layout.columns.map((column) => ({
          ...column,
          panes: column.panes.map((pane) => ({ ...pane, tabIds: strip(pane.tabIds) })),
        })),
      },
    };
  });
  let unassignedTabIds = strip(plan.unassignedTabIds);
  if (target.kind === "unassigned") {
    unassignedTabIds = [...unassignedTabIds, ...tabIds];
  } else {
    const nextGroups = groups.map((group) => {
      if (group.groupId !== target.groupId) return group;
      if (group.disposition === "keep" || !group.layout) {
        return { ...group, tabIds: [...group.tabIds, ...tabIds] };
      }
      const paneTitle = target.paneTitle;
      const columns = group.layout.columns.map((column, columnIndex) => ({
        ...column,
        panes: column.panes.map((pane, paneIndex) => {
          const isDefault = columnIndex === 0 && paneIndex === 0;
          const matches = paneTitle ? pane.title === paneTitle : isDefault;
          return matches ? { ...pane, tabIds: [...pane.tabIds, ...tabIds] } : pane;
        }),
      }));
      const layout = { columns };
      return { ...group, layout, tabIds: flattenLayoutTabIds(layout), disposition: "reorganize" as const };
    });
    return { ...plan, groups: nextGroups, unassignedTabIds };
  }
  return { ...plan, groups, unassignedTabIds };
}

export function validateEditedPlan(
  plan: GroupingPlan,
  allowedTabIds: Iterable<string>,
  _existingWorkspaceIds: Iterable<string>,
  existingWorkspaceNames: Iterable<string> = [],
): string[] {
  const allowed = new Set([...allowedTabIds]);
  const existingNames = new Set([...existingWorkspaceNames]);
  const existingIds = new Set([..._existingWorkspaceIds]);
  const errors: string[] = [];
  const appearances = new Map<string, number>();
  const note = (id: string) => appearances.set(id, (appearances.get(id) ?? 0) + 1);

  if (!isJapaneseGroupingName(plan.title)) errors.push("プラン名が不正です");
  const groupIds = plan.groups.map((group) => group.groupId);
  const groupIdError = uniqueStrings(groupIds, "groupId");
  if (groupIdError) errors.push(groupIdError);

  const validName = plan.nameSource === "evidence" ? validEvidenceName : isJapaneseGroupingName;
  const adoptedNewNames: string[] = [];
  for (const group of plan.groups) {
    if (!validName(group.title)) errors.push(`グループ「${group.groupId}」の名前が不正です`);
    if (group.disposition === "keep") {
      if (group.destination.kind !== "current_locations") {
        errors.push(`グループ「${group.title}」には今の場所に残す設定と移動先の両方が指定されています`);
      }
      if (group.layout !== null) errors.push(`グループ「${group.title}」を今の場所に残す設定と、新しい配置の指定が重なっています`);
    }
    if (group.adopted && group.disposition === "reorganize") {
      if (group.destination.kind === "current_locations") {
        errors.push(`グループ「${group.title}」を再配置するには移動先を選んでください`);
      }
      if (group.destination.kind === "existing_workspace" && !existingIds.has(group.destination.workspaceId)) errors.push("存在しないワークスペースへの合流です");
      if (!group.layout) {
        errors.push(`グループ「${group.title}」の配置が決まっていません`);
        continue;
      }
      if (group.layout.columns.length === 0) errors.push(`グループ「${group.title}」にタブの表示場所がありません`);
      for (const column of group.layout.columns) {
        if (column.existingColumnPaneId !== undefined && (!column.existingColumnPaneId.trim() || group.destination.kind !== "existing_workspace")) errors.push("移動先に指定した表示場所を確認できません");
        if (column.panes.length === 0) errors.push(`グループ「${group.title}」に空の表示場所があります`);
        for (const pane of column.panes) {
          if (pane.tabIds.length === 0) errors.push(`グループ「${group.title}」にタブのない表示場所があります`);
          if (pane.existingPaneId !== undefined && (!pane.existingPaneId.trim() || group.destination.kind !== "existing_workspace")) errors.push("既存の表示場所への追加先が不正です");
        }
      }
      const layoutIds = flattenLayoutTabIds(group.layout);
      if ([...group.tabIds].sort().join("\0") !== [...layoutIds].sort().join("\0")) {
        errors.push(`グループ「${group.title}」で選んだタブと配置案のタブが一致しません`);
      }
      if (group.destination.kind === "new_workspace") {
        if (!validName(group.destination.proposedName)) {
          errors.push(`グループ「${group.title}」の新ワークスペース名が不正です`);
        } else {
          adoptedNewNames.push(group.destination.proposedName);
        }
      }
      layoutIds.forEach(note);
    } else {
      group.tabIds.forEach(note);
    }
  }
  const adoptedNameError = uniqueStrings(adoptedNewNames, "新ワークスペース名");
  if (adoptedNameError) errors.push(adoptedNameError);
  // A plan by kind renames and empties workspaces, so the engine compares the
  // names that are left after it.
  for (const name of plan.strategy === "kind" ? [] : adoptedNewNames) {
    if (existingNames.has(name)) errors.push(`「${name}」は別のワークスペースで使用中です。別の名前を選んでください`);
  }
  plan.unassignedTabIds.forEach(note);
  plan.closeTabIds?.forEach(note);
  for (const id of allowed) {
    if ((appearances.get(id) ?? 0) !== 1) errors.push(`タブ ${id} の出現回数が1ではありません`);
  }
  return errors;
}


export function classifyStale(
  baseline: readonly AnalysisBaselineEntry[],
  current: readonly Workspace[],
  targetTabIds: ReadonlySet<string>,
  destinationWorkspaceIds: ReadonlySet<string>,
): StaleIssue[] {
  const issues: StaleIssue[] = [];
  const currentIndex = tabIndex(current);
  const currentWorkspaceIds = new Set(current.map((workspace) => workspace.id));

  for (const workspaceId of destinationWorkspaceIds) {
    if (!currentWorkspaceIds.has(workspaceId)) {
      issues.push({
        code: "workspace_missing",
        workspaceId,
        message: `移動先のワークスペースが見つかりません`,
      });
    }
  }

  for (const entry of baseline) {
    if (!targetTabIds.has(entry.tabId)) continue;
    const live = currentIndex.get(entry.tabId);
    if (!live) {
      issues.push({
        code: "tab_closed",
        tabId: entry.tabId,
        message: `配置案にあるタブはすでに閉じられています`,
      });
      continue;
    }
    if (live.tab.sessionId !== entry.sessionId) {
      issues.push({
        code: "session_mismatch",
        tabId: entry.tabId,
        message: `ワークスペース「${shownName(live.workspace.name)}」にあるタブのセッションが分析後に変わりました`,
      });
    }
    if (live.workspace.id !== entry.workspaceId || live.pane.id !== entry.paneId) {
      issues.push({
        code: "tab_moved",
        tabId: entry.tabId,
        message: `分析後にタブの場所が変わりました。現在のワークスペースは「${shownName(live.workspace.name)}」です`,
      });
    }
  }
  return issues;
}


function tabLabel(workspaces: readonly Workspace[], tabId: string): string {
  const found = tabIndex(workspaces).get(tabId);
  return found?.tab.label?.trim() || "無名タブ";
}

export function buildApplyReport(
  before: readonly Workspace[],
  expected: GroupingExpectedResult,
): GroupingApplyReport {
  const nameById = new Map(before.map((workspace) => [workspace.id, workspace.name]));
  return {
    moved: expected.movedTabIds.map((tabId) => ({
      tabId,
      from: findTabLocation(before, tabId) ?? { workspaceId: "", paneId: "", sessionId: "" },
      to: expected.tabs[tabId],
      label: tabLabel(before, tabId),
    })),
    kept: expected.keptTabIds.map((tabId) => ({
      tabId,
      location: expected.tabs[tabId] ?? findTabLocation(before, tabId) ?? { workspaceId: "", paneId: "", sessionId: "" },
      label: tabLabel(before, tabId),
    })),
    unassigned: expected.unassignedTabIds.map((tabId) => ({
      tabId,
      location: expected.tabs[tabId] ?? findTabLocation(before, tabId) ?? { workspaceId: "", paneId: "", sessionId: "" },
      label: tabLabel(before, tabId),
    })),
    blocked: [],
    errors: [],
    emptyWorkspaceIds: expected.emptyWorkspaceIds,
    emptyWorkspaceNames: expected.emptyWorkspaceIds.map((id) => nameById.get(id) ?? id),
  };
}


export function previewKindForTab(plan: GroupingPlan, tabId: string): TabPreviewKind {
  if (plan.unassignedTabIds.includes(tabId)) return "unassigned";
  const group = plan.groups.find((item) => item.tabIds.includes(tabId));
  if (!group) return "untouched";
  if (!group.adopted || group.disposition === "keep") return "kept";
  return "moved";
}

export function planCardStats(plan: GroupingPlan, baseline: readonly AnalysisBaselineEntry[]): {
  moved: number;
  newWorkspaces: number;
  kept: number;
  warnings: number;
} {
  const adopted = plan.groups.filter((group) => group.adopted && group.disposition === "reorganize");
  return {
    moved: adopted.reduce((sum, group) => sum + group.tabIds.length, 0),
    newWorkspaces: adopted.filter((group) => group.destination.kind === "new_workspace").length,
    kept: baseline.length - adopted.reduce((sum, group) => sum + group.tabIds.length, 0),
    warnings: plan.warnings.length,
  };
}


export interface GroupingAnalysisDependencies {
  scan: () => Promise<GroupingScan>;
  judge: (prompt: string, requestId: string) => Promise<string>;
  requestId: () => string;
  onProgress?: (stage: GroupingAnalysisStage) => void;
  now?: () => number;
  requestedStrategy?: GroupingStrategy;
}

export type GroupingAnalysisStage = "scanning" | "judging" | "validating" | "retrying";

export const TAB_GROUPING_PROMPT_VERSION = "tab-grouping-v8";

export interface GroupingAnalysisTimings {
  totalMs: number;
  scanMs: number;
  judgeMs: number;
  validationMs: number;
  judgeRequests: number;
}

export interface GroupingAnalysisResult {
  /** A transient attribute fallback is shown once and retried on the next opportunity. */
  attributeRetryable?: boolean;
  scan: GroupingScan;
  parsed: ParseGroupingResult;
  retried: boolean;
  raw: string;
  timings?: GroupingAnalysisTimings;
}

export async function runGroupingAnalysis(
  deps: GroupingAnalysisDependencies,
): Promise<GroupingAnalysisResult> {
  const now = deps.now ?? (() => performance.now());
  const startedAt = now();
  let judgeMs = 0;
  let validationMs = 0;
  let judgeRequests = 0;
  deps.onProgress?.("scanning");
  const scan = await deps.scan();
  const scanMs = Math.max(0, now() - startedAt);
  const finish = (parsed: ParseGroupingResult, retried: boolean, raw: string): GroupingAnalysisResult => ({
    scan, parsed, retried, raw,
    timings: {
      totalMs: Math.max(0, now() - startedAt),
      scanMs, judgeMs, validationMs, judgeRequests,
    },
  });
  const judge = async (prompt: string, requestId: string) => {
    judgeRequests += 1;
    const started = now();
    try {
      return await deps.judge(prompt, requestId);
    } finally {
      judgeMs += Math.max(0, now() - started);
    }
  };
  if (scan.tabs.length === 0) {
    return finish({
      status: "invalid",
      reason: "再配置できる生きたターミナルがありません",
      issues: [{ scope: "response", reason: "再配置できる生きたターミナルがありません" }],
      raw: "",
      validPlans: [],
    }, false, "");
  }
  const allowed = scan.tabs.map((tab) => tab.id);
  const workspaceIds = scan.workspaceIds;
  const firstId = deps.requestId();
  const names = scan.workspaces.map((workspace) => workspace.name);
  deps.onProgress?.("judging");
  const request = groupingPromptRequest(scan, deps.requestedStrategy);
  const firstRaw = await judge(buildGroupingPrompt(scan, request.payload), firstId);
  deps.onProgress?.("validating");
  const parse = (raw: string) => {
    const started = now();
    try {
      return parseGroupingOutput(raw, allowed, workspaceIds, names, request.references);
    } finally {
      validationMs += Math.max(0, now() - started);
    }
  };
  let parsed = parse(firstRaw);
  if (parsed.status === "ok") {
    return finish(parsed, false, firstRaw);
  }
  const secondId = deps.requestId();
  deps.onProgress?.("retrying");
  const retryIssues = parsed.issues.map((issue) => {
    let reason = issue.reason;
    for (const [short, id] of [...request.references.tabIds, ...request.references.workspaceIds]) {
      reason = reason.replaceAll(id, short);
    }
    return { ...issue, reason };
  });
  const secondRaw = await judge(buildGroupingPrompt(scan, request.payload, retryIssues), secondId);
  deps.onProgress?.("validating");
  parsed = parse(secondRaw);
  return finish(parsed, true, secondRaw);
}
