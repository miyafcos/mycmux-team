import { invoke } from "@tauri-apps/api/core";
import type { Pane, PaneTab, Workspace } from "../types";
import type { ClosedFrom } from "../stores/closedPaneStore";
import { getCurrentSessionEpoch } from "./attachEpoch";
import { codexRestoreNoticeEpoch } from "./codexRestoreLifecycle";
import type { PaneTabConfig, WindowFragment } from "./ipc";
import { trialAgentOffMessage, trialCliMissingMessage } from "./agentWireLifecycle";
import { isDeclaredTab } from "./tabLifecycle";
import { shownName } from "./autoNameOwnership";
import { closingTabLabel } from "./closingTabLabel";
import type {
  ConversationRef, WireAnswer, WireConversationStatus, WireHistoryBoundary, WireHistoryPage, WireTranscriptEntry,
} from "./agentWireTypes";

export interface AgentWireBoot {
  runningEnabled: true;
  generation: string;
  fixtureUpdateVersion?: string;
  /** DESIGN-C3 §3.5: this boot's switches for the agents besides Codex. */
  agents?: TrialAgentSwitches;
  /** The agents whose conversation port this build has. */
  available?: string[];
  /** Only a known absence blocks launch. Claude can defer discovery until the user starts it. */
  agentCli?: Partial<TrialAgentSwitches>;
  /** C3a step 6: this is the test machine, which does not use a real Gemini. A boot value without it takes Gemini as usable. */
  blocksRealGemini?: boolean;
  /** Why this machine cannot run claude-codex: it needs the native program beside its Windows launcher. */
  claudeCodexLack?: "windowsOnly" | "missing";
}

export type TrialAgent = "codex" | "gemini" | "grok" | "claude" | "claude-codex";
/** claude-codex's switch is written only while it is on. */
export type TrialAgentSwitches = Record<"gemini" | "grok" | "claude", boolean> & { "claude-codex"?: boolean };
export const trialAgentNames: Record<TrialAgent, string> =
  { codex: "Codex", gemini: "Gemini", grok: "Grok", claude: "Claude", "claude-codex": "claude-codex" };

export interface TrialStartEntry {
  agent: TrialAgent;
  label: string;
  disabled: boolean;
  reason?: string;
}

/** The name of the program a person runs in a terminal for the agent (Gemini's is `agy`). */
const trialAgentCommands: Partial<Record<TrialAgent, string>> =
  { gemini: "agy", grok: "grok", claude: "claude", "claude-codex": "claude-codex" };

/** The CLI's name, for the sentences that tell the person to sign in (`agy`, `grok`); undefined for an agent with none. */
export function trialAgentCommand(agent: TrialAgent): string | undefined {
  return trialAgentCommands[agent];
}

/**
 * DESIGN-C3 §3.5, C3a step 6: why an agent's conversation cannot be started or continued on this boot, one reason; the order
 * when they overlap is the switch off, no port in this version, the test machine, then no CLI. Codex has none here (it
 * follows the trial's own switch). A fact the boot value does not carry counts as there and usable.
 */
export function trialAgentUnavailableReason(boot: AgentWireBoot | undefined, agent: TrialAgent): string | undefined {
  if (agent === "codex") return undefined;
  const name = trialAgentNames[agent];
  if (boot?.runningEnabled !== true || boot.agents?.[agent] !== true) return trialAgentOffMessage(name);
  if (!boot.available?.includes(agent)) return `この版では ${name} の会話はまだ使えません。`;
  if (agent === "gemini" && boot.blocksRealGemini === true) return "テスト機では本物の Gemini を使いません。";
  if (agent === "claude-codex") {
    if (boot.claudeCodexLack === "windowsOnly") return "claude-codex の会話の表示は Windows だけで使えます。端末のタブで使ってください。";
    if (boot.claudeCodexLack === "missing") {
      return "claude-codex の会話の表示には、claude-codex.cmd の隣の claude-codex-native.exe が要ります。端末のタブはそのまま使えます。";
    }
    return undefined;
  }
  const command = trialAgentCommands[agent];
  if (command && boot.agentCli?.[agent] === false) return trialCliMissingMessage(name, command);
  return undefined;
}

/**
 * DESIGN-C3 §3.5: the entry list, Codex, Gemini, Grok, Claude, claude-codex, with the reason each cannot start.
 * `accountTab`: the shown tab has its own account (ADR 0021 no. 8); the view runs on the default one only.
 */
export function trialStartEntries(boot: AgentWireBoot | undefined, ready: boolean, accountTab = false): TrialStartEntry[] {
  return (["codex", "gemini", "grok", "claude", "claude-codex"] as const).map(agent => {
    const label = `会話の表示で ${trialAgentNames[agent]} を始める`;
    const reason = trialAgentUnavailableReason(boot, agent)
      ?? (accountTab ? "会話の表示は既定のアカウントだけで動きます。" : undefined);
    return reason ? { agent, label, disabled: true, reason } : { agent, label, disabled: !ready };
  });
}

/** Both send and save_draft count UTF-8 bytes. Keep the user's whole draft editable. */
export function trialClaudeDraftTooLarge(draft = ""): boolean {
  const limit = 256 * 1024;
  return draft.length > limit || (draft.length * 3 > limit && new TextEncoder().encode(draft).length > limit);
}

/** Whether the agent's conversation speaks Claude's stream-json, so Claude's rules apply to it. */
export function trialAgentIsClaudePort(agent: TrialAgent | undefined): agent is "claude" | "claude-codex" {
  return agent === "claude" || agent === "claude-codex";
}

/** Whether the agent's conversation is one of the ACP ports (Gemini and Grok). */
export function trialAgentIsAcp(agent: TrialAgent | undefined): agent is "gemini" | "grok" {
  return agent === "gemini" || agent === "grok";
}

/**
 * The name a conversation's tab wears (C3a step 6): the agent's name, counted per agent among the tabs of the place, so a
 * place with one Gemini tab and one Codex tab shows "Gemini" and "Codex", and two of Gemini show "Gemini 1" and "Gemini 2".
 */
export function trialTabName(tabs: readonly AgentWireTabProjection[], tab: AgentWireTabProjection): string {
  const agent = tab.agent ?? "codex";
  const same = tabs.filter(row => (row.agent ?? "codex") === agent);
  const name = trialAgentNames[agent];
  return same.length <= 1 ? name : `${name} ${same.findIndex(row => row.tabId === tab.tabId) + 1}`;
}

declare global {
  interface Window {
    __MYCMUX_AGENT_WIRE_BOOT__?: AgentWireBoot;
    __MYCMUX_AGENT_WIRE_DOCUMENT__?: string;
  }
}

export function agentWireTrialBoot(): AgentWireBoot | undefined {
  return globalThis.window?.__MYCMUX_AGENT_WIRE_BOOT__;
}

// Tauri supplies the flag during document initialization, before the React entry points load.
export const trialUiEnabled = agentWireTrialBoot() !== undefined;

export function trialUpdateFixture(profile?: string | null): string | undefined {
  if (import.meta.env.VITE_E2E === "1" && profile === "c2c-wire-e2e") {
    return agentWireTrialBoot()?.fixtureUpdateVersion;
  }
  return undefined;
}

export interface AgentWirePlacement {
  generation: string;
  revision: string;
}

export interface AgentWirePlace {
  workspaceId: string;
  paneId: string;
}

export interface AgentWireTab {
  id: string;
  sessionId: string;
  place: AgentWirePlace;
  kind: string | null;
  declared: boolean;
}

export type TrialCloseScope =
  | { kind: "window" }
  | { kind: "workspace"; workspaceId: string }
  | { kind: "place"; place: AgentWirePlace }
  | { kind: "tabs"; tabIds: string[] }
  | { kind: "trialTab"; tabId: string; allocation: string };

export interface TrialCloseResult {
  operation: string;
  phase: "confirm" | "running" | "waiting" | "partial" | "complete";
  targets: {
    tab: AgentWireTab;
    epoch: string | null;
    result: "untouched" | "waiting" | "stopped" | "refused" | "unconfirmed";
    error: string | null;
  }[];
  trialTabs: string[];
  normalCloseOrder?: string | null;
  quits?: boolean;
  supersededSessions?: string[];
  trialTargets: {
    tabId: string;
    allocation: string;
    place: AgentWirePlace;
    result: "untouched" | "waiting" | "stopped" | "refused" | "unconfirmed";
    error: string | null;
    /** Filled from the placement when the close is prepared; Rust's receipt does not carry it. */
    agent?: TrialAgent;
  }[];
}

interface TrialDocument {
  proof: string;
}

function getPublicationId(): string | undefined {
  return (globalThis as typeof globalThis & { __MYCMUX_LAYOUT_PUBLICATION_ID__?: string })
    .__MYCMUX_LAYOUT_PUBLICATION_ID__;
}

async function getDocument(): Promise<TrialDocument> {
  const window = globalThis.window;
  const ready = window?.__MYCMUX_AGENT_WIRE_DOCUMENT__;
  if (ready) return { proof: ready };
  return new Promise((resolve, reject) => {
    if (!window) { reject(new Error("trial_document_unconfirmed")); return; }
    const event = "mycmux-agent-wire-document";
    const finish = () => {
      const proof = window.__MYCMUX_AGENT_WIRE_DOCUMENT__;
      if (proof) {
        window.clearTimeout(timeout);
        window.removeEventListener(event, finish);
        resolve({ proof });
      }
    };
    const timeout = window.setTimeout(() => {
      window.removeEventListener(event, finish);
      reject(new Error("trial_document_unconfirmed"));
    }, 5000);
    window.addEventListener(event, finish);
    finish();
  });
}

export const TRIAL_PLACEMENT_EVENT = "mycmux:trial-placement-changed";

let sequence = 0n;

export async function publishTrialWindowFragment(
  fragment: WindowFragment, publicationId: string | undefined,
): Promise<void> {
  const revision = (++sequence).toString();
  const { useWorkspaceListStore, usePaneMetadataStore } = await import("../stores/workspaceStore");
  const current = useWorkspaceListStore.getState().workspaces;
  const metadata = usePaneMetadataStore.getState().metadata;
  const savedCwds = new Map(fragment.workspaces.flatMap(workspace => workspace.panes.flatMap(pane =>
    (pane.tabs ?? []).map(tab => [tab.tab_id, tab.cwd] as const))));
  const savedPaneCwds = new Map(fragment.workspaces.flatMap(workspace => workspace.panes.map(pane =>
    [pane.pane_id, pane.cwd] as const)));
  // An empty folder reads as no folder. "" passes every `??`, and Rust cannot open a conversation
  // in it: on the test machine a pane's folder read "" after a start, and 6 of 14 starts were
  // refused with "作業フォルダを開けません" (C3 R0 design §2.2 no. 4, 12/5).
  const folder = (value: string | null | undefined) => (value?.trim() ? value : undefined);
  // The ordinary save/transfer serializer omits transient tabs. Carry only
  // their placement identity, without feeding them into the old saved layout.
  const layout = {
    window_label: fragment.window_label,
    workspaces: current.map(workspace => ({
      id: workspace.id, name: workspace.name,
      panes: workspace.panes.map(pane => {
        // After the pane's own folder, the sources the saved layout (`toConfig`) uses, though not in its
        // order (review R2-3, R3-7): the folder the pane's process was last seen in, the folder the shown
        // tab's process was last seen in (which the save does not look at), the shown tab's folder (the
        // save takes it for a terminal only), then the saved fragment's. Empty ones are skipped.
        const active = pane.tabs.find(tab => tab.id === pane.activeTabId);
        const paneFolder = folder(pane.cwd) ?? folder(metadata[pane.sessionId]?.cwd)
          ?? folder(active ? metadata[active.sessionId]?.cwd : undefined) ?? folder(active?.cwd)
          ?? folder(savedPaneCwds.get(pane.id));
        return {
          pane_id: pane.id, cwd: paneFolder ?? null,
          tabs: pane.tabs.map(tab => ({
            tab_id: tab.id, session_id: tab.sessionId, type: tab.type ?? null,
            lifecycle: isDeclaredTab(tab) ? "declared" : null,
            ephemeral: tab.ephemeral ?? false, agent_id: tab.agentId,
            cwd: folder(savedCwds.get(tab.id)) ?? folder(metadata[tab.sessionId]?.cwd) ?? folder(tab.cwd) ?? paneFolder,
            agent_kind: tab.agentKind ?? metadata[tab.sessionId]?.agentKind,
            agent_session_id: tab.agentSessionId ?? metadata[tab.sessionId]?.agentSessionId,
            claude_session_id: tab.claudeSessionId ?? metadata[tab.sessionId]?.claudeSessionId,
            agent_account_id: tab.agentAccountId,
            label: tab.label, label_source: tab.labelSource, display_name: tab.displayName,
          })),
        };
      }),
    })),
  };
  const document = await getDocument();
  await invoke("agent_wire_status", {
    request: { action: "publish", document, sequence: revision, fragment, layout, publicationId },
  });
  window.dispatchEvent(new Event(TRIAL_PLACEMENT_EVENT));
}

/**
 * How long one question to Rust about a close may go unanswered (C3 R0 review R3-2). Rust answers each
 * from its state without waiting (the stop runs in a task of its own, `close::drive`), so the limit is
 * reached only when an answer is lost. Without it the close that asked never returned: what it held (the
 * window's close mark, its save, its plan) stayed held, and the window could not be closed again.
 */
export const TRIAL_CLOSE_ANSWER_LIMIT_MS = 20_000;

/** `answer`, or `trial_close_unanswered` once `TRIAL_CLOSE_ANSWER_LIMIT_MS` has passed without it. */
function withinAnswerLimit<T>(answer: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("trial_close_unanswered")), TRIAL_CLOSE_ANSWER_LIMIT_MS);
  });
  return Promise.race([answer, limit]).finally(() => clearTimeout(timer));
}

async function trialClose(request: object): Promise<TrialCloseResult> {
  return withinAnswerLimit((async () => invoke<TrialCloseResult>("agent_wire_close", {
    request, document: await getDocument(), publicationId: getPublicationId(),
  }))());
}

export function matchCloseScope(place: AgentWirePlace, tabId: string, scope: TrialCloseScope): boolean {
  switch (scope.kind) {
    case "window": return true;
    case "workspace": return place.workspaceId === scope.workspaceId;
    case "place": return place.workspaceId === scope.place.workspaceId && place.paneId === scope.place.paneId;
    case "tabs": return scope.tabIds.includes(tabId);
    case "trialTab": return false;
  }
}

function wireTab(place: AgentWirePlace, tab: PaneTab): AgentWireTab {
  return { id: tab.id, sessionId: tab.sessionId, place, kind: tab.type ?? null, declared: isDeclaredTab(tab) };
}

function sameTab(left: AgentWireTab, right: AgentWireTab): boolean {
  return left.id === right.id && left.sessionId === right.sessionId && left.kind === right.kind
    && left.declared === right.declared && left.place.workspaceId === right.place.workspaceId
    && left.place.paneId === right.place.paneId;
}

export function wireTabs(workspaces: readonly Workspace[], scope: TrialCloseScope): AgentWireTab[] {
  return workspaces.flatMap(workspace => workspace.panes.flatMap(pane => {
    const place = { workspaceId: workspace.id, paneId: pane.id };
    return pane.tabs.filter(tab => matchCloseScope(place, tab.id, scope)).map(tab => wireTab(place, tab));
  }));
}

export function trialClosePresentation(
  plan: TrialCloseResult, workspaces: readonly Workspace[], scope: TrialCloseScope,
): { panes: Pane[]; targetLabels: string[] } {
  const expected = new Map(plan.targets.map(({ tab }) => [tab.id, tab]));
  const actual = wireTabs(workspaces, scope);
  if (actual.length !== expected.size || actual.some(tab => {
    const reserved = expected.get(tab.id);
    return !reserved || !sameTab(reserved, tab);
  })) throw new Error("trial_close_targets_changed");

  const trialTargets = plan.trialTargets ?? [];
  const panes: Pane[] = [];
  const targetLabels: string[] = [];
  for (const workspace of workspaces) {
    workspace.panes.forEach((pane, index) => {
      const tabs = pane.tabs.filter(tab => expected.get(tab.id)?.place.workspaceId === workspace.id
        && expected.get(tab.id)?.place.paneId === pane.id);
      const trial = trialTargets.filter(({ place }) => place.workspaceId === workspace.id && place.paneId === pane.id);
      const location = shownName(workspace.name) + " / \u8868\u793a\u5834\u6240 " + (index + 1);
      tabs.forEach(tab => targetLabels.push(location + " / " + closingTabLabel(tab)));
      const counts: Partial<Record<TrialAgent, number>> = {};
      trial.forEach(({ agent = "codex" }) => {
        const number = counts[agent] = (counts[agent] ?? 0) + 1;
        targetLabels.push(location + " / " + trialAgentNames[agent] + " \u306e\u4f1a\u8a71 " + number);
      });
      if (tabs.length || trial.length) panes.push({ ...pane, tabs });
    });
  }
  if (targetLabels.length !== plan.targets.length + trialTargets.length) throw new Error("trial_close_targets_changed");
  return { panes, targetLabels };
}

export function captureTrialCloseOwners(workspaces: readonly Workspace[]) {
  return new Map(workspaces.flatMap(workspace => workspace.panes.flatMap(pane => pane.tabs.map(tab => [
    tab.id, { tab, attachEpoch: getCurrentSessionEpoch(tab.sessionId) },
  ] as const))));
}

export function stoppedTrialCloseOwners(
  receipt: TrialCloseResult, workspaces: readonly Workspace[],
  before: ReturnType<typeof captureTrialCloseOwners>,
) {
  const stopped = new Map(receipt.targets.filter(row => row.result === "stopped").map(row => [row.tab.id, row]));
  const superseded = new Set(receipt.supersededSessions);
  return workspaces.flatMap(workspace => workspace.panes.flatMap(pane => pane.tabs.flatMap(tab => {
    const row = stopped.get(tab.id);
    const owner = before.get(tab.id);
    const place = { workspaceId: workspace.id, paneId: pane.id };
    if (!row || owner?.tab !== tab || !sameTab(row.tab, wireTab(place, tab))
        || owner.attachEpoch !== getCurrentSessionEpoch(tab.sessionId) || superseded.has(tab.sessionId)) return [];
    const activeEpoch = codexRestoreNoticeEpoch(tab.sessionId);
    if (activeEpoch != null && String(activeEpoch) !== row.epoch) return [];
    return [{ workspace, pane, tab, epoch: row.epoch }];
  })));
}

const closeDraftHolds = new Map<string, () => void>();
/** When each plan's prepare request was sent, on the monotonic clock: Rust refuses a confirm 180 s
 * after its prepare (close.rs CONFIRMATION_LIFETIME, an `Instant` taken while preparing), so a start
 * taken before the request never reads as later than Rust's, and a wall-clock change cannot move it. */
const closePreparedAt = new WeakMap<TrialCloseResult, number>();
/** The plan that replaced a caller's plan after a refused confirm (C3 R0), by the caller's plan. */
const closeReplacements = new WeakMap<TrialCloseResult, TrialCloseResult>();
const TRIAL_CLOSE_CONFIRMATION_MS = 180_000;

function releaseCloseDrafts(operation: string): void {
  closeDraftHolds.get(operation)?.();
  closeDraftHolds.delete(operation);
}

export async function quitLastTrialWindow(): Promise<boolean> {
  if (!agentWireTrialBoot()) return false;
  return invoke<boolean>("quit_last_trial_window", { document: await getDocument(), publicationId: getPublicationId() });
}

export async function prepareTrialClose(
  scope: TrialCloseScope, tabs: AgentWireTab[], automatic: boolean,
  canRetrySingleTab?: () => boolean, from?: ClosedFrom,
): Promise<TrialCloseResult> {
  const document = await getDocument();
  const publicationId = getPublicationId();
  // The same limit as the close's own answers (review R3-2): a close asks this again when it prepares anew.
  const readPlacement = () => withinAnswerLimit(invoke<Omit<TrialPlacement, "closedTab">>("agent_wire_status", {
    request: { action: "placement", document, publicationId },
  }));
  const { generation, revision, tabs: trials = [] } = await readPlacement();
  const targets = automatic || scope.kind === "tabs" ? [] : trials.filter(trial => scope.kind === "trialTab"
    ? trial.tabId === scope.tabId && trial.allocation === scope.allocation
    : matchCloseScope(trial.place, trial.tabId, scope));
  let draftSaveFailed = false;
  const onWindowSaveFailure = scope.kind === "window" ? () => { draftSaveFailed = true; } : undefined;
  const release = targets.length
    ? await (await import("../stores/trialConversationStore")).holdTrialDraftsForClose(targets.map(tab => tab.tabId), onWindowSaveFailure)
    : undefined;
  try {
    const requestedAt = performance.now();
    const prepare = (revision: string) => trialClose({ action: "prepare", placement: { generation, revision },
      scope, tabs, automatic, ...(from ? { from } : {}), ...(draftSaveFailed ? { draftSaveFailed: true } : {}) });
    const plan = await prepare(revision).catch(async error => {
      // Publishing a new sibling can race the initial placement read. Rust
      // has not reserved anything yet. Retry once with the very same target.
      if (automatic || scope.kind !== "tabs" || tabs.length !== 1 || !canRetrySingleTab
        || (error instanceof Error ? error.message : error) !== "trial_close_targets_changed") throw error;
      const fresh = await readPlacement();
      if (fresh.generation !== generation || fresh.revision === revision || !canRetrySingleTab()) throw error;
      return prepare(fresh.revision);
    });
    if (plan.phase === "confirm" && plan.trialTargets?.some(target =>
      !targets.some(tab => tab.tabId === target.tabId && tab.allocation === target.allocation))) {
      await cancelTrialClose(plan.operation);
      throw new Error("trial_close_targets_changed");
    }
    if (release) {
      if (closeDraftHolds.has(plan.operation)) release();
      else closeDraftHolds.set(plan.operation, release);
    }
    for (const target of plan.trialTargets ?? []) target.agent = targets.find(tab => tab.tabId === target.tabId)?.agent;
    closePreparedAt.set(plan, requestedAt);
    return plan;
  } catch (error) {
    release?.();
    throw error;
  }
}

/** Codex unloads a closed conversation's thread about 30-60 s after the request;
 * Rust waits up to 90 s for that (direct.rs UNLOAD_WAIT). */
const TRIAL_CLOSE_WAIT_MS = 100_000;

export async function confirmTrialClose(operation: string, tabs: AgentWireTab[]): Promise<TrialCloseResult> {
  let receipt = await observeTrialClose(operation);
  if (receipt.phase === "confirm") receipt = await trialClose({ action: "confirm", operation, tabs });
  return waitTrialClose(operation, receipt);
}

async function waitTrialClose(operation: string, accepted: TrialCloseResult): Promise<TrialCloseResult> {
  let receipt = accepted;
  const running = receipt.phase === "running" || receipt.phase === "waiting"
    ? (receipt.trialTargets ?? []).map(target => target.tabId) : [];
  // The conversations show that they are closing while Codex unloads them (30-60 s).
  const store = running.length ? await import("../stores/trialConversationStore") : undefined;
  store?.markTrialCloseRunning(running, true);
  try {
    const stopWaiting = Date.now() + TRIAL_CLOSE_WAIT_MS;
    while (receipt.phase === "running" || receipt.phase === "waiting") {
      if (Date.now() >= stopWaiting) return receipt;
      await new Promise(resolve => setTimeout(resolve, 75));
      receipt = await trialClose({ action: "observe", operation });
    }
    return receipt;
  } finally {
    store?.markTrialCloseRunning(running, false);
  }
}

/** Rust's placement keeps each terminal tab's label, cwd and agent fields, so a rename, a `cd` or a
 * newly detected agent while the person reads the close dialog publishes a new revision, and the
 * prepared plan's confirm is refused with `trial_close_changed` (C3 R0, test machine `r0m-n1`).
 * Rust checks the revision before the rows, terminal generations and conversation allocations
 * (ipc.rs `is_for` runs before close.rs `confirm`), and nothing is stopped before that. Only that
 * refusal of the confirm request itself is retried: the plan is cancelled, prepared again by the
 * caller's own `prepareAgain` (so its own checks run again), and confirmed only when the fresh plan
 * would stop exactly the rows the person agreed to, with the same terminal generations. Each new
 * plan is handed to `onPlan` before anything can fail, and the caller cancels or finalizes it;
 * `cancelPreparedTrialClose` with the caller's first plan also cancels it. */
const TRIAL_CLOSE_REPREPARE_LIMIT = 2;

function closeTargetsKey(plan: TrialCloseResult): string {
  const place = (row: AgentWirePlace) => [row.workspaceId, row.paneId];
  return JSON.stringify([
    plan.targets.map(({ tab, epoch }) => [tab.id, tab.sessionId, tab.kind, tab.declared, ...place(tab.place), epoch])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    (plan.trialTargets ?? []).map(target => [target.tabId, target.allocation, ...place(target.place)])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  ]);
}

export async function confirmFreshTrialClose(
  plan: TrialCloseResult, tabs: () => AgentWireTab[],
  prepareAgain: () => Promise<TrialCloseResult>, onPlan: (plan: TrialCloseResult) => void,
): Promise<TrialCloseResult> {
  let current = plan;
  for (let attempt = 0; ; attempt += 1) {
    const observed = await observeTrialClose(current.operation);
    if (observed.phase !== "confirm") return waitTrialClose(current.operation, observed);
    let accepted: TrialCloseResult;
    try {
      accepted = await trialClose({ action: "confirm", operation: current.operation, tabs: tabs() });
    } catch (error) {
      const changed = String(error instanceof Error ? error.message : error).includes("trial_close_changed");
      if (!changed || attempt >= TRIAL_CLOSE_REPREPARE_LIMIT) throw error;
      // Without the time of the person's agreement, a fresh plan could outlive it: keep the refusal.
      const preparedAt = closePreparedAt.get(plan);
      if (preparedAt === undefined) throw error;
      if (performance.now() - preparedAt >= TRIAL_CLOSE_CONFIRMATION_MS) {
        throw new Error("trial_close_confirmation_expired");
      }
      // Keep the conversations' drafts held across cancel and prepare, so no send slips in between.
      const held = (current.trialTargets ?? []).map(target => target.tabId);
      const bridge = held.length
        ? await (await import("../stores/trialConversationStore")).holdTrialDraftsForClose(held)
        : undefined;
      try {
        await cancelTrialClose(current.operation);
        const fresh = await prepareAgain();
        if (fresh.phase !== "confirm") throw new Error("trial_close_busy");
        closePreparedAt.set(fresh, preparedAt);
        current = fresh;
        closeReplacements.set(plan, fresh);
        onPlan(fresh);
        if (closeTargetsKey(fresh) !== closeTargetsKey(plan)) throw new Error("trial_close_targets_changed");
      } finally {
        bridge?.();
      }
      continue;
    }
    return waitTrialClose(current.operation, accepted);
  }
}

export async function cancelTrialClose(operation: string, removedTabIds?: string[]): Promise<void> {
  try {
    await trialClose({ action: "cancel", operation, ...(removedTabIds?.length ? { removedTabIds } : {}) });
  } catch (error) {
    // Rust no longer holds this plan, so nothing keeps its drafts closed.
    if (String(error instanceof Error ? error.message : error).includes("trial_close_changed")) releaseCloseDrafts(operation);
    throw error;
  }
  releaseCloseDrafts(operation);
  window.dispatchEvent(new Event(TRIAL_PLACEMENT_EVENT));
}

/** Lets go of the draft hold of a close Rust no longer holds (it answered trial_close_changed),
 * whatever a cancel answers: a cancel refused for another reason (a lifecycle starting meanwhile)
 * must not keep the drafts closed (C3 R0 third review B). */
export function releaseLostTrialClose(operation: string): void {
  releaseCloseDrafts(operation);
}

/** Cancels a plan its caller prepared, and the plan that replaced it after a refused confirm, if
 * any. It never throws: a plan Rust no longer holds has nothing left to cancel. */
export async function cancelPreparedTrialClose(plan: TrialCloseResult): Promise<void> {
  const replacement = closeReplacements.get(plan);
  if (replacement) await cancelTrialClose(replacement.operation).catch(() => {});
  await cancelTrialClose(plan.operation).catch(() => {});
}

export async function finalizeTrialClose(operation: string): Promise<void> {
  await trialClose({ action: "finalize", operation });
  releaseCloseDrafts(operation);
  window.dispatchEvent(new Event(TRIAL_PLACEMENT_EVENT));
}

export async function observeTrialClose(operation: string): Promise<TrialCloseResult> {
  return trialClose({ action: "observe", operation });
}

export function requireCompleteTrialClose(receipt: TrialCloseResult): void {
  if (receipt.phase !== "complete") {
    const failed = receipt.targets.find(target => target.error !== null)
      ?? receipt.trialTargets.find(target => target.error !== null);
    throw new Error(failed?.error ?? (
      receipt.phase === "partial" ? "trial_close_partial" : "trial_close_unconfirmed"
    ));
  }
}


export interface AgentWireStatus {
  runningEnabled: boolean;
  nextEnabled: boolean | null;
  nextRevision?: string;
  // Review F-07: the last two are an ON flag whose ledger could not be opened; that boot runs as OFF.
  readReason: "enabled" | "disabled" | "missing" | "invalid" | "link" | "unavailable" | "ledgerUnreadable" | "ledgerNewer";
  generation: string | null;
  /** Only on an ON boot (DESIGN-C3 §3.5). `next` is null when a write's result is unknown. */
  agents?: {
    running: TrialAgentSwitches & { codex: boolean };
    next: TrialAgentSwitches | null;
    readReason: "read" | "missing" | "invalid" | "link" | "unavailable";
  };
}

export interface AgentWireActor {
  document: { proof: string };
  publicationId?: string;
}

export interface AgentWireTabProjection {
  tabId: string;
  allocation: string;
  place: AgentWirePlace;
  /** The conversation's agent (DESIGN-C3 §3.1). A tab without it is a Codex one (the only agent before C3). */
  agent?: TrialAgent;
  activity: "ready" | "sending" | "turning" | "awaitingAnswer" | "closing" | "unknown" | "stopped";
  hasHistory: boolean;
}

export async function agentWireActor(): Promise<AgentWireActor> {
  return { document: await getDocument(), publicationId: getPublicationId() };
}

// The private IDs used here are never inserted into PaneTab or a PTY store.
interface TrialClosedSource {
  sourceWindow?: string;
  display?: { closedAt: number; from: ClosedFrom; workspaceName: string; ordinal?: number | null } | null;
}

export interface TrialClosedTab extends TrialClosedSource {
  kind?: "trial";
  agent?: TrialAgent;
  hasSession?: boolean;
  tabId: string;
  place: AgentWirePlace;
  order: string;
}

export interface TrialRecoveryTab extends TrialClosedSource {
  kind: "recovery";
  operation: string;
  order: string;
  snapshot: {
    place: AgentWirePlace;
    workspaceName: string;
    paneIndex: number;
    tabIndex: number;
    insertIndex: number;
    reopenId: string;
    tab: PaneTabConfig;
  };
}

export interface TrialPlacement extends AgentWirePlacement {
  tabs: AgentWireTabProjection[];
  closedTab: TrialClosedTab | TrialRecoveryTab | null;
}

/** Only the status of a conversation saved in the previous Codex home carries this marker. */
export interface LegacyCodex {
  home?: string;
  threadId?: string;
}

export type TrialStatus = { terminalOpen?: boolean } & (
  | (WireConversationStatus & { draft: string; hasHistory: boolean; resumed?: boolean; verifiedVersion: boolean })
  | { tabId: string; activity: "stopped" | "unknown"; draft: string; hasHistory: boolean;
      transcript?: WireTranscriptEntry[]; reason?: string; recoveryGeneration?: string; cancelOwner?: ConversationRef;
      legacyCodex?: LegacyCodex; rolloutPending?: boolean }
);

export interface TrialHistory {
  lease: string;
  pending: boolean;
  boundary?: WireHistoryBoundary;
  page?: WireHistoryPage;
}

async function trialStatus<T>(request: object): Promise<T> {
  return invoke("agent_wire_status", { request: { ...await agentWireActor(), ...request } });
}

export async function readTrialPlacement(): Promise<TrialPlacement> {
  const [placement, closedTab] = await Promise.all([
    trialStatus<Omit<TrialPlacement, "closedTab">>({ action: "placement" }),
    trialStatus<TrialPlacement["closedTab"]>({ action: "closedTab" }),
  ]);
  return { ...placement, closedTab };
}

export function readTrialConversation(tab: string, after?: string, checkRollout = false): Promise<TrialStatus> {
  return trialStatus({ action: "conversation", tab, after, ...(checkRollout ? { checkRollout: true } : {}) });
}

export function saveTrialDraft(tab: string, draft: string): Promise<void> {
  return trialStatus({ action: "draft", tab, draft });
}

export function acknowledgeAccountDrafts(operation: string, saved: boolean): Promise<void> {
  return trialStatus({ action: "acknowledgeAccountDrafts", operation, saved });
}

export function readTrialClosedTabs(): Promise<(TrialClosedTab | TrialRecoveryTab)[]> {
  return trialStatus({ action: "closedTab", all: true });
}

function recoveryRef(closed: TrialRecoveryTab) {
  return { operation: closed.operation, order: closed.order, tab: closed.snapshot.reopenId, sourceWindow: closed.sourceWindow };
}

export function claimTrialRecovery(closed: TrialRecoveryTab): Promise<TrialRecoveryTab> {
  return trialStatus({ action: "claimRecovery", ...recoveryRef(closed) });
}

export function releaseTrialRecovery(closed: TrialRecoveryTab): Promise<void> {
  return trialStatus({ action: "releaseRecovery", tab: closed.snapshot.reopenId });
}

export function acknowledgeTrialRecovery(closed: TrialRecoveryTab): Promise<void> {
  return trialStatus({ action: "acknowledgeRecovery", ...recoveryRef(closed) });
}

export function restoreTrialTab(closed: TrialClosedTab, place: AgentWirePlace): Promise<void> {
  return trialStatus({ action: "restoreTab", tab: closed.tabId, order: closed.order, sourceWindow: closed.sourceWindow, place });
}

export async function startTrialConversation(
  place: AgentWirePlace, operation: string, existingTab?: string, draft?: string, agent?: TrialAgent, replaceMissingThread?: string,
) {
  // Rust reads a missing agent as Codex. Every other agent must identify itself.
  return invoke<{ tabId?: string; conversation?: ConversationRef; reason?: string; replacedThreadId?: string; missingThreadId?: string }>("agent_wire_start", {
    request: { actor: await agentWireActor(), place, operation, existingTab, draft, ...(agent && agent !== "codex" ? { agent } : {}),
      ...(replaceMissingThread ? { replaceMissingThread } : {}) },
  });
}

export async function sendTrialText(conversation: ConversationRef, operationId: string, text: string) {
  return invoke<{ turnId: string }>("agent_wire_send", {
    request: { actor: await agentWireActor(), send: { conversation, operationId, text } },
  });
}

export async function steerTrialTurn(conversation: ConversationRef, turn: string, text: string) {
  return invoke("agent_wire_steer", { request: { actor: await agentWireActor(), conversation, turn, text } });
}

export async function interruptTrialTurn(conversation: ConversationRef, turn: string) {
  return invoke("agent_wire_interrupt", { request: { actor: await agentWireActor(), conversation, turn } });
}

export async function answerTrialRequest(conversation: ConversationRef, requestId: string, answer: WireAnswer) {
  return invoke("agent_wire_answer", { request: { actor: await agentWireActor(), conversation, requestId, answer } });
}

export async function readTrialHistory(tab: string, lease?: string, position?: string): Promise<TrialHistory> {
  return invoke("agent_wire_history", {
    request: { actor: await agentWireActor(), tab, lease, position },
  });
}
