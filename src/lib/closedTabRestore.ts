import { invoke, isTauri } from "@tauri-apps/api/core";
import {
  claimClosedPanes, getClosedPaneEntries, loadClosedPanes, pendingBatchCloses, returnClosedPanes,
  type ClosedPaneEntry,
} from "../stores/closedPaneStore";
import { useWorkspaceListStore } from "../stores/workspaceListStore";
import { useWorkspaceLayoutStore, type ClosedTabPlace, type RestoredTab } from "../stores/workspaceLayoutStore";
import { usePaneMetadataStore } from "../stores/paneMetadataStore";
import { applyStructuralActivation } from "./focusController";
import { useUiStore } from "../stores/uiStore";
import { useDashboardViewStore } from "../stores/dashboardViewStore";
import { useToastStore } from "../stores/toastStore";
import { beginLayoutOperation } from "./layoutQuit";
import { agentIdForSessionKind, conversationRecordProblems } from "./agentSessionConfig";
import { isAppShellClosing } from "./mainDashboardRequests";
import { isDetachedDashboardHost } from "./dashboardHost";
import type { TrialOpenOutcome } from "./trialClosedTab";
import { selectedTrialPaneTab, selectTrialTab } from "../stores/trialConversationStore";
import { listenForPeerSocketCommandEvent, requestPeerSocketCommand, SocketCommandDeadlineError } from "./socketCommandWindows";
import { focusWindow, getWindowFragments } from "./ipc";
import { MAIN_WINDOW_LABEL, windowLabel } from "./windowContext";

let queue: Promise<unknown> = Promise.resolve();

/** One reopen at a time, so that repeated key presses cannot open one twice. */
function inTurn<T>(run: () => Promise<T>): Promise<T> {
  const next = queue.then(run);
  queue = next.catch(() => undefined);
  return next;
}

function notice(message: string, kind: "info" | "warning" = "info"): void {
  useToastStore.getState().pushToast(message, kind, undefined, undefined, undefined, kind === "warning" ? "failure" : "user-action");
}

type RecordProblem = keyof typeof conversationRecordProblems;

function isRecordProblem(reason: string): reason is RecordProblem {
  return Object.prototype.hasOwnProperty.call(conversationRecordProblems, reason);
}

class ReopenFailure extends Error {
  constructor(readonly reason: "identity" | "silent" | "failed" | "busy" | "unavailable" | RecordProblem) {
    super(reason);
  }
}

function isEntryTab(entry: ClosedPaneEntry, tabId: string, kind: string | null | undefined,
  conversation: string | null | undefined, account: string | null | undefined, published = false): boolean {
  if (!entry.agentSessionId) return tabId === entry.tabId;
  if (conversation !== entry.agentSessionId) {
    // An older publication may still lack the identity. Ask its owner before making a copy.
    if (tabId !== entry.tabId || conversation) return false;
    if (published) return true;
    throw new ReopenFailure("identity");
  }
  if (!kind) {
    if (published) return true;
    throw new ReopenFailure("identity");
  }
  return kind === entry.agentKind && (account ?? undefined) === entry.agentAccountId;
}

function findHere(entry: ClosedPaneEntry): RestoredTab | null {
  const metadata = usePaneMetadataStore.getState().metadata;
  let match: RestoredTab | null = null;
  for (const workspace of useWorkspaceListStore.getState().workspaces) {
    for (const pane of workspace.panes) {
      for (const tab of pane.tabs) {
        const live = metadata[tab.sessionId];
        const legacy = live?.claudeSessionId ?? tab.claudeSessionId;
        if (!isEntryTab(entry, tab.id, live?.agentKind ?? tab.agentKind ?? (legacy ? "claude" : null),
          live?.agentSessionId ?? tab.agentSessionId ?? legacy, tab.agentAccountId)) continue;
        if (match) throw new ReopenFailure("identity");
        match = { workspaceId: workspace.id, paneId: pane.id, tabId: tab.id, sessionId: tab.sessionId };
      }
    }
  }
  return match;
}

function hasWorkspaceHere(entry: ClosedPaneEntry): boolean {
  return useWorkspaceListStore.getState().workspaces.some((workspace) => workspace.id === entry.workspaceId);
}

function hasPaneHere(entry: ClosedPaneEntry): boolean {
  return useWorkspaceListStore.getState().workspaces.some((workspace) => workspace.panes.some((pane) => pane.id === entry.paneId));
}

/**
 * What the other windows last published: which one had the tab, and which one
 * has the place it goes back to. It can be out of date, so the window is asked.
 */
async function lookElsewhere(entry: ClosedPaneEntry) {
  const peers: string[] = [];
  if (!isTauri()) return { peers, homeIn: undefined, openIn: undefined };
  let openIn: string | undefined;
  let paneIn: string | undefined;
  let workspaceIn: string | undefined;
  try {
    for (const fragment of await getWindowFragments()) {
      const label = fragment.window_label;
      if (label === windowLabel()) continue;
      if (!fragment.pending) peers.push(label);
      for (const workspace of fragment.workspaces) {
        if (workspace.id === entry.workspaceId) workspaceIn ??= label;
        for (const pane of workspace.panes) {
          if (entry.paneId && pane.pane_id === entry.paneId) paneIn ??= label;
          for (const tab of pane.tabs ?? []) {
            if (!isEntryTab(entry, tab.tab_id ?? "", tab.agent_kind ?? (tab.claude_session_id ? "claude" : null),
              tab.agent_session_id ?? tab.claude_session_id, tab.agent_account_id, true)) continue;
            if (openIn && openIn !== label) throw new ReopenFailure("identity");
            openIn = label;
          }
        }
      }
    }
  } catch (error) {
    throw error instanceof ReopenFailure ? error : new ReopenFailure("silent");
  }
  // The pane first, else the workspace; this window's own comes before another's.
  const homeIn = hasPaneHere(entry) ? undefined : paneIn ?? (hasWorkspaceHere(entry) ? undefined : workspaceIn);
  return { openIn, homeIn, peers };
}

/** Someone may be typing in a setup screen that came up after the tab was asked for (`askedAt`): it stays in front. */
function setupCameUp(askedAt: number): boolean {
  const { workspaceSetupVisible, workspaceSetupOpenedAt } = useUiStore.getState();
  return workspaceSetupVisible && workspaceSetupOpenedAt > askedAt;
}

function show({ workspaceId, paneId, tabId, sessionId }: RestoredTab): void {
  // Only the window actually showing a tab should take focus from a draft.
  globalThis.document?.querySelector<HTMLTextAreaElement>("textarea.cmux-composer-field:focus")?.blur();
  const dashboard = useDashboardViewStore.getState();
  if (dashboard.open) dashboard.close();
  // The setup screen keeps its fields, but would stay in front of the tab.
  useUiStore.getState().setWorkspaceSetupVisible(false);
  useWorkspaceListStore.getState().setActiveWorkspace(workspaceId);
  const place = { workspaceId, paneId };
  if (selectedTrialPaneTab(place)) selectTrialTab(place);
  useWorkspaceLayoutStore.getState().setActivePaneTab(workspaceId, paneId, tabId);
  useUiStore.getState().setZoomedPaneId(null);
  applyStructuralActivation(sessionId);
}

function restore(entry: ClosedPaneEntry, made: ClosedTabPlace["made"]): RestoredTab {
  const launchEnv: Record<string, string> | undefined = entry.agentKind && entry.agentSessionId
    ? { MYCMUX_RESUME: entry.agentKind, MYCMUX_SESSION_ID: entry.agentSessionId, MYCMUX_AGENT_KIND: entry.agentKind }
    : entry.restartEnv;
  const shell = launchEnv?.MYCMUX_LAUNCH_TARGET === "shell";
  return useWorkspaceLayoutStore.getState().restoreClosedTab({
    workspaceId: entry.workspaceId,
    workspaceName: entry.workspaceName,
    paneId: entry.paneId,
    tabId: entry.tabId,
    paneTabIds: entry.paneTabIds,
    wasActive: entry.wasActive,
    fallbackWorkspaceId: useWorkspaceListStore.getState().activeWorkspaceId,
    made,
  }, {
    agentId: "shell-starter",
    label: entry.label ?? undefined,
    labelSource: entry.labelSource,
    launchLabel: entry.launchLabel,
    displayName: entry.displayName,
    displayNameSource: entry.displayNameSource,
    cwd: entry.cwd ?? undefined,
    agentKind: shell ? undefined : entry.agentKind ?? undefined,
    agentSessionId: entry.agentSessionId ?? undefined,
    lastProcess: entry.lastProcess,
    agentAccountId: shell ? undefined : entry.agentAccountId,
    launchEnv,
    origin: entry.origin,
    delegatedByTabId: entry.delegatedByTabId,
    delegatedByAgentSessionId: entry.delegatedByAgentSessionId,
    delegatedAt: entry.delegatedAt,
  });
}

// ---- asking another window ---------------------------------------------------

const PEER_EVENTS = { request: "mycmux://closed-tab", response: "mycmux://closed-tab-result" };
/** Only shows a tab the window already has. */
const SHOW = "closed_tab.show";
/** May also put the tab back into its pane or workspace there. */
const RESTORE = "closed_tab.restore";
const CREATE = "closed_tab.create_workspace";
const TRIAL = "closed_tab.trial";
/** The asked window does nothing after this long, */
const PEER_ACT_MS = 1_500;
/** and is waited for longer, so that it cannot act after the asker gave up. */
const PEER_WAIT_MS = 3_000;

interface PeerRequest {
  entry: ClosedPaneEntry;
  front: boolean;
  askedAt: number;
  madePanes: string[];
  actBefore: number;
}

interface PeerAnswer {
  ok: boolean;
  reason?: ReopenFailure["reason"];
  added?: boolean;
  /** It is in front there, so the window may come forward. */
  shown?: boolean;
  madePanes?: string[];
}

async function askWindow(
  label: string, command: string, request: Omit<PeerRequest, "actBefore">,
): Promise<PeerAnswer | "notSent"> {
  const now = Date.now();
  let answer: PeerAnswer;
  try {
    answer = await requestPeerSocketCommand(label, command, { ...request, actBefore: now + PEER_ACT_MS },
      { command, receivedAt: now, deadline: now + PEER_WAIT_MS }, { events: PEER_EVENTS }) as PeerAnswer;
  } catch (error) {
    if (!(error instanceof SocketCommandDeadlineError) || error.phase === "before_dispatch") return "notSent";
    // The owner may already have inserted it. Only ask it to show what it has.
    if (command !== SHOW) {
      const check = await askWindow(label, SHOW, request);
      if (check !== "notSent" && check.ok) return check;
    }
    throw new ReopenFailure("silent");
  }
  if (answer.reason) throw new ReopenFailure(answer.reason);
  return answer;
}

async function bringForward(label: string): Promise<void> {
  await focusWindow(label).catch((error: unknown) => console.warn("[mycmux] could not focus the other window:", error));
}

function answerRequest(command: string, { entry, front, askedAt, madePanes, actBefore }: PeerRequest): PeerAnswer {
  // A window on its way out takes its tabs with it, so it has nothing to show.
  if (Date.now() >= actBefore || isAppShellClosing()) return { ok: false };
  const finish = beginLayoutOperation();
  if (!finish) return { ok: false, reason: "busy" };
  try {
    let tab = findHere(entry);
    const made = { panes: new Set(madePanes) };
    const added = !tab;
    if (!tab) {
      if (command === CREATE) {
        if (isDetachedDashboardHost()) return { ok: false };
        tab = restore({ ...entry, workspaceId: entry.workspaceId ?? crypto.randomUUID() }, made);
      } else {
        if (command !== RESTORE || !(hasPaneHere(entry) || hasWorkspaceHere(entry))) return { ok: false };
        tab = restore(entry, made);
      }
    }
    const shown = front && !setupCameUp(askedAt);
    if (shown) show(tab);
    return { ok: true, added, shown, madePanes: [...made.panes] };
  } catch (error) {
    return { ok: false, reason: error instanceof ReopenFailure ? error.reason : "failed" };
  } finally {
    finish();
  }
}

/** A tearout can ask a regular window to restore a trial row, but never sends the recovery data. */
export async function reopenTrialInRegularWindow(id: string, workspaceId: string): Promise<TrialOpenOutcome> {
  const fragments = await getWindowFragments().catch(() => null);
  if (!fragments) return "unavailable";
  const peers = fragments.filter(peer => !peer.pending && peer.window_label !== windowLabel());
  const priority = (peer: typeof peers[number]) => peer.workspaces.some(item => item.id === workspaceId)
    ? 2 : Number(peer.window_label === MAIN_WINDOW_LABEL);
  for (const peer of peers.sort((a, b) => priority(b) - priority(a))) {
    const now = Date.now();
    try {
      const outcome = await requestPeerSocketCommand(peer.window_label, TRIAL, { id },
        { command: TRIAL, receivedAt: now, deadline: now + PEER_WAIT_MS }, { events: PEER_EVENTS }) as TrialOpenOutcome | null;
      if (!outcome) continue;
      if (outcome === "opened") await bringForward(peer.window_label);
      return outcome;
    } catch (error) {
      if (error instanceof SocketCommandDeadlineError && error.phase === "before_dispatch") continue;
      return "silent";
    }
  }
  return "failed";
}

async function answerTrialRequest(id: string): Promise<TrialOpenOutcome | null> {
  if (isDetachedDashboardHost() || isAppShellClosing()) return null;
  const { listTrialClosedEntries, reopenTrialEntry } = await import("./trialClosedTab");
  const entries = await listTrialClosedEntries().catch(() => null);
  if (!entries) return "unavailable";
  const entry = entries.find(row => row.id === id);
  return entry ? reopenTrialEntry(entry) : "taken";
}

/** Every window answers, so that a closed tab can go back to the window that has its place. */
export function connectClosedTabRequests(): () => void {
  let alive = true;
  let stop: (() => void) | undefined;
  void listenForPeerSocketCommandEvent(
    (request) => [SHOW, RESTORE, CREATE, TRIAL].includes(request.cmd),
    async (request) => request.cmd === TRIAL
      ? answerTrialRequest((request.args as unknown as { id: string }).id)
      : answerRequest(request.cmd, request.args as unknown as PeerRequest),
    undefined,
    PEER_EVENTS,
  ).then((unlisten) => {
    if (alive) stop = unlisten;
    else unlisten();
  }).catch((error: unknown) => console.warn("[mycmux] cannot answer about closed tabs:", error));
  return () => { alive = false; stop?.(); };
}

// ---- reopening ---------------------------------------------------------------

interface Reopen {
  /** Bring the tab to the front; an undo leaves the screen as it is. */
  front: boolean;
  /** When this was asked for, before the wait for an earlier reopen or for the record. */
  askedAt: number;
  /** This window has no list of workspaces, so it must not add one. */
  sameWorkspaces?: boolean;
  made: ClosedTabPlace["made"];
  /** Panes that got a new id here because their own is in a window that did not answer. */
  renamed: Map<string, string>;
}

async function checkedGrokEntry(entry: ClosedPaneEntry): Promise<ClosedPaneEntry> {
  const status = await invoke<string>("check_layout_conversation", {
    kind: "grok", accountId: entry.agentAccountId ?? null, conversationId: entry.agentSessionId,
    sessionId: entry.paneSessionId, tabId: entry.tabId, createdAt: entry.workspaceCreatedAt,
    hasTurns: entry.hasTurns ?? true, beforeLaunch: true,
  }).catch(() => "unavailable");
  if (status === "ok") return entry;
  if (status !== "new_grok") throw new ReopenFailure(isRecordProblem(status) ? status : "unavailable");
  // Only this launch changes. On failure the caller puts the original entry back.
  return { ...entry, agentSessionId: null, restartEnv: {
    MYCMUX_LAUNCH_TARGET: "grok", MYCMUX_SESSION_ID: crypto.randomUUID(),
  } };
}

/**
 * Shows the entry's tab or puts it back. `null`: a window that may still have
 * it did not answer, so the entry must be kept.
 */
async function bringBack(
  entry: ClosedPaneEntry, { front, askedAt, sameWorkspaces, made, renamed }: Reopen,
): Promise<{ added: boolean; resumable?: boolean } | null> {
  if (entry.agentSessionId && !agentIdForSessionKind(entry.agentKind)) {
    throw new ReopenFailure("identity");
  }
  const showHere = (tab: RestoredTab) => {
    if (front && !setupCameUp(askedAt)) show(tab);
  };
  const open = findHere(entry);
  if (open) {
    showHere(open);
    return { added: false };
  }
  const { openIn, homeIn, peers } = await lookElsewhere(entry);
  if (openIn) {
    const answer = await askWindow(openIn, SHOW, { entry, front, askedAt, madePanes: [] });
    if (answer === "notSent") return null;
    if (answer.ok) {
      if (answer.shown) await bringForward(openIn);
      return { added: false };
    }
  }
  if (entry.agentKind === "grok" && entry.agentSessionId) {
    entry = await checkedGrokEntry(entry);
  }
  const resumable = !!entry.agentSessionId;
  if (homeIn) {
    const answer = await askWindow(homeIn, RESTORE, { entry, front, askedAt, madePanes: [...made.panes] });
    if (answer !== "notSent" && answer.ok) {
      for (const paneId of answer.madePanes ?? []) made.panes.add(paneId);
      if (answer.shown) await bringForward(homeIn);
      return { added: answer.added === true, resumable };
    }
  }
  const workspaceHere = hasWorkspaceHere(entry);
  if (sameWorkspaces && !workspaceHere && !hasPaneHere(entry)) {
    // A tearout has no workspace picker. Only a regular window can create the missing workspace.
    for (const label of peers.sort((a, b) => Number(b === MAIN_WINDOW_LABEL) - Number(a === MAIN_WINDOW_LABEL))) {
      const answer = await askWindow(label, CREATE, { entry, front, askedAt, madePanes: [] });
      if (answer === "notSent" || !answer.ok) continue;
      if (answer.shown) await bringForward(label);
      return { added: answer.added === true, resumable };
    }
    throw new ReopenFailure("failed");
  }
  let target = entry;
  if (homeIn) {
    // Its place belongs to that window: no second workspace or pane with the same id.
    const old = entry.paneId ?? entry.id;
    const paneId = renamed.get(old) ?? crypto.randomUUID();
    renamed.set(old, paneId);
    target = { ...entry, paneId, workspaceId: workspaceHere ? entry.workspaceId : undefined };
  }
  showHere(restore(target, made));
  return { added: true, resumable };
}

const newReopen = (front: boolean): Reopen => ({ front, askedAt: Date.now(), made: { panes: new Set() }, renamed: new Map() });

type ReopenOptions = Pick<Reopen, "sameWorkspaces" | "askedAt">;

/** "taken": another window has it. "silent" and "failed" leave the record where it was. */
export type ReopenOutcome = "opened" | "taken" | "unsent" | ReopenFailure["reason"];

/** Takes one record and reopens its tab, in front. Run inside a turn. */
async function openEntry(id: string, options: ReopenOptions): Promise<ReopenOutcome> {
  const finish = beginLayoutOperation();
  if (!finish) return "busy";
  try {
    let entry: ClosedPaneEntry | undefined;
    try {
      [entry] = await claimClosedPanes([id]);
    } catch (error) {
      return error instanceof Error && error.message === "closed_tabs_unsent" ? "unsent" : "unavailable";
    }
    if (!entry) return "taken";
    try {
      if (await bringBack(entry, { ...newReopen(true), ...options })) return "opened";
    } catch (error) {
      returnClosedPanes([entry]);
      return error instanceof ReopenFailure ? error.reason : "failed";
    }
    returnClosedPanes([entry]);
    return "silent";
  } finally {
    finish();
  }
}

// Retry missing records in case they have returned, but warn only once per entry in a run of shortcuts.
let missingOnLastPress = new Set<string>();

/** Ctrl+Shift+T. `expectedId` reopens that entry and no other. */
export function reopenLatestClosedTab(expectedId?: string, options: { sameWorkspaces?: boolean } = {}): Promise<void> {
  const request = { ...options, askedAt: Date.now() };
  return inTurn(async () => {
    await loadClosedPanes();
    // Failed entries go back at their original time. Try each at most once per key press.
    const ids = getClosedPaneEntries().map(entry => entry.id).reverse();
    const reported = missingOnLastPress;
    if (!expectedId) missingOnLastPress = new Set();
    let skipped: RecordProblem | undefined;
    for (const id of ids) {
      if (expectedId && id !== expectedId) continue;
      const outcome = await openEntry(id, request);
      if (outcome === "taken") continue;
      if (!expectedId && outcome === "not_found" && id !== ids[ids.length - 1]) {
        missingOnLastPress.add(id);
        if (reported.has(id)) continue;
        notice("会話の記録が見つからない。もう一度押すと、その前のタブに進む。", "warning");
        return;
      }
      // Its CLI can still be ending. Another tab must not open in its place.
      if (isRecordProblem(outcome) && outcome !== "running") {
        skipped ??= outcome;
        continue;
      }
      if (outcome !== "opened") {
        notice(outcome === "running" ? conversationRecordProblems.running : "今は戻せません", "warning");
        return;
      }
      break;
    }
    if (skipped) notice(conversationRecordProblems[skipped], "warning");
  });
}

/** One row of the list of closed tabs; the list says why when it could not be opened. */
export function reopenClosedEntry(id: string, options: { sameWorkspaces?: boolean } = {}): Promise<ReopenOutcome> {
  const request = { ...options, askedAt: Date.now() };
  return inTurn(async () => {
    await loadClosedPanes();
    return openEntry(id, request);
  });
}

interface UndoCount {
  found: number;
  restored: number;
  resumable: number;
  problems: Set<string>;
}

function restoreBatchEntries(batch: string, reopen: Reopen): Promise<UndoCount | null> {
  return inTurn(async () => {
    await loadClosedPanes();
    const finish = beginLayoutOperation();
    if (!finish) return null;
    const count: UndoCount = { found: 0, restored: 0, resumable: 0, problems: new Set() };
    try {
      // Newest first: each tab finds the neighbours it had when it closed.
      const ids = getClosedPaneEntries().filter((entry) => entry.batch === batch).map((entry) => entry.id).reverse();
      const entries = await claimClosedPanes(ids).catch(() => null);
      if (!entries) return null;
      for (const entry of entries) {
        count.found += 1;
        try {
          const back = await bringBack(entry, reopen);
          if (!back) {
            returnClosedPanes([entry]);
          } else if (back.added) {
            // An already open tab is not counted: nothing was added.
            count.restored += 1;
            if (back.resumable) count.resumable += 1;
          }
        } catch (error) {
          returnClosedPanes([entry]);
          if (error instanceof ReopenFailure && isRecordProblem(error.reason)) {
            count.problems.add(conversationRecordProblems[error.reason]);
          } else {
            count.problems.add("今は戻せません");
          }
        }
      }
    } finally {
      finish();
    }
    return count;
  });
}

function report(count: UndoCount | null): void {
  if (!count) {
    notice("今は戻せません", "warning");
    return;
  }
  if (count.found === 0) return;
  const result = count.restored === count.found
    ? `${count.restored}件のタブを戻しました`
    : `${count.found}件中${count.restored}件を戻しました`;
  if (count.problems.size) notice(`${result}。${[...count.problems].join("")}`, "warning");
  else notice(count.restored > 0 && count.resumable === count.restored ? `${result}。開くと続きから始まります` : result);
}

/**
 * The undo of one tab sweep. The tabs go back without coming to the front, so no
 * AI starts until the user opens its tab.
 */
export async function restoreClosedBatch(batch: string): Promise<void> {
  const reopen = newReopen(false);
  const late = pendingBatchCloses(batch);
  report(await restoreBatchEntries(batch, reopen));
  if (!late) return;
  // Waited outside the turn, so that a hung close does not hold up Ctrl+Shift+T.
  await late;
  report(await restoreBatchEntries(batch, reopen));
}
