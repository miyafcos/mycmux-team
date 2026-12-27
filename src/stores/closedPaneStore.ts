import { getTurnMarkPersistSnapshot, hasSentTurn } from "../components/terminal/terminalTurnMarkers";
import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { AgentSessionKind, Pane, PaneTab, Workspace } from "../types";
import { usePaneMetadataStore, type PaneMetadata } from "./paneMetadataStore";
import { useCliAccountStore } from "./cliAccountStore";
import { useWorkspaceListStore } from "./workspaceListStore";
import { getTabDisplayLabel } from "../lib/tabDisplayLabel";
import { isRestorableTab } from "../lib/tabLifecycle";
import { resolveDisplayAgentKind } from "../lib/agentDisplayKind";
import { keepConversationOnShellReturn } from "../lib/liveAgentMetadata";
import { getCatalogEntry, isValidLaunchAccountId } from "../lib/agentCatalog";
import { SWITCHABLE_PROVIDERS } from "../lib/cliAccounts";
import { agentIdForSessionKind } from "../lib/agentSessionConfig";
import { scheduleClosedPaneLeftoverCheck, type ClosedPaneProcessTarget } from "../lib/paneLeftoverNotifications";
import { addClosedTabs, getClosedTabs, takeClosedTabs, type ClosedTabList } from "../lib/ipc";

/** `closed_tabs.rs` keeps the same number. */
const CLOSED_PANE_LIMIT = 60;

/**
 * Closing a whole workspace is a single gesture, so it must not be able to
 * evict the entire close history recorded by every other gesture (pane close,
 * tab-pill ×, tab sweep). A workspace close records at most half the stack;
 * the other half stays reachable by pressing Ctrl+Shift+T past the workspace's
 * own entries.
 */
export const CLOSED_WORKSPACE_BULK_LIMIT = Math.floor(CLOSED_PANE_LIMIT / 2);

/** Where the close was asked for. "window" is a window closed with its tabs. */
export type ClosedFrom = "button" | "key" | "sweep" | "command" | "window";

export interface CloseContext {
  from: ClosedFrom;
  /** One tab sweep, so that its undo brings back exactly what it closed. */
  batch?: string;
  /** The pane before the first close of this sweep. */
  paneTabIds?: string[];
  /** In-memory only, never part of a saved entry. */
  beforeStop?: ReadonlyMap<string, string | null | undefined>;
}

/** Where a closed pane/tab came from, so reopen can land it back home. */
export interface ClosedPaneOrigin {
  workspaceId?: string | null;
  /** Display/fallback only — the id is what reopen matches on. */
  workspaceName?: string | null;
}

/**
 * Written to disk and kept across restarts: only what reopening needs. Never add
 * conversation text, drafts, screen contents, a whole environment or credentials.
 */
export interface ClosedPaneEntry {
  id: string;
  closedAt: number;
  from: ClosedFrom;
  batch?: string;
  /** Original PTY identity, distinct from the agent conversation id. */
  paneSessionId?: string;
  /** Evidence for the same unsent check used by layout recovery. */
  workspaceCreatedAt?: number;
  hasTurns?: boolean;
  cwd: string | null;
  label: string | null;
  labelSource?: "user" | "ai" | "launch";
  launchLabel?: string;
  displayName?: string;
  displayNameSource?: "auto";
  agentKind: AgentSessionKind | null;
  agentSessionId: string | null;
  /** The registered account the tab was started with, when it is this CLI's. */
  agentAccountId?: string;
  /** A saved agy mark is for display only, never a launch instruction. */
  lastProcess?: "agy";
  /** Starts the tab's CLI anew when there is no conversation to resume. */
  restartEnv?: Record<string, string>;
  /** Source workspace id; absent when it could not be resolved at close time. */
  workspaceId?: string;
  /** Source workspace name captured at close time (display/fallback). */
  workspaceName?: string;
  paneId?: string;
  tabId?: string;
  /** The pane's tab ids in order when this one closed. */
  paneTabIds?: string[];
  /** The pane was showing this tab. */
  wasActive?: boolean;
  delegatedByTabId?: string;
  delegatedByAgentSessionId?: string;
  delegatedAt?: number;
  origin?: PaneTab["origin"];
  /** Orders this entry against the closed chat tabs of the trial view. */
  order?: string;
}

const closedPanes: ClosedPaneEntry[] = [];
/** Recorded here but not yet acknowledged by the backend. */
const unsent = new Map<string, ClosedPaneEntry>();
const sending = new Set<string>();
let lastClosedAt = 0;
let seenRevision = -1;
let loading: Promise<boolean> | null = null;
let listening = false;
let queue: Promise<unknown> = Promise.resolve();
let flushScheduled = false;
let retryTimer: ReturnType<typeof setTimeout> | undefined;

const listeners = new Set<() => void>();

/** For a view of the list: called whenever it may have changed. */
export function onClosedPanesChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function changed(): void {
  for (const listener of listeners) listener();
}

export function closedPaneOrder(entry: ClosedPaneEntry): string | undefined {
  return entry.order;
}

export function withClosedPaneOrder<T>(order: string | null | undefined, commit: () => T): T {
  const previous = new Set(closedPanes);
  const result = commit();
  if (order) {
    for (const entry of closedPanes) {
      if (!previous.has(entry)) entry.order = order;
    }
  }
  return result;
}

// ---- where a close came from -------------------------------------------------

const closeSources = new Map<string, CloseContext>();
const batchCloses = new Map<string, Set<Promise<unknown>>>();
let closingByKey = false;

/** For callers that close through a shared command: `keys` are tab, pane or workspace ids. */
export async function withCloseSource<T>(keys: readonly string[], context: CloseContext, close: () => Promise<T>): Promise<T> {
  for (const key of keys) closeSources.set(key, context);
  try {
    return await close();
  } finally {
    for (const key of keys) closeSources.delete(key);
  }
}

/** Call from a key handler before it closes something in the same turn. */
export function noteCloseByKey(): void {
  closingByKey = true;
  queueMicrotask(() => { closingByKey = false; });
}

/** Read it before the first await of a close. */
export function closeContext(keys: readonly string[], fallback: "button" | "command"): CloseContext {
  for (const key of keys) {
    const context = closeSources.get(key);
    if (context) return context;
  }
  return { from: closingByKey && fallback === "button" ? "key" : fallback };
}

/** A close that outlives its caller's time limit is still part of its sweep. */
export function trackBatchClose(batch: string, done: Promise<unknown>): void {
  const waiting = batchCloses.get(batch) ?? new Set();
  batchCloses.set(batch, waiting.add(done));
  void done.finally(() => {
    waiting.delete(done);
    if (waiting.size === 0) batchCloses.delete(batch);
  });
}

export function pendingBatchCloses(batch: string): Promise<unknown> | null {
  const waiting = batchCloses.get(batch);
  return waiting ? Promise.allSettled([...waiting]) : null;
}

// ---- the list every window shares --------------------------------------------

function native(): boolean {
  try {
    return isTauri();
  } catch {
    return false;
  }
}

/** Backend calls run one at a time, so a take never overtakes the add before it. */
function inOrder<T>(run: () => Promise<T>): Promise<T> {
  const next = queue.then(run);
  queue = next.catch(() => undefined);
  return next;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

const restartKeys = ["MYCMUX_LAUNCH_TARGET", "MYCMUX_LAUNCH_MODEL", "MYCMUX_LAUNCH_EFFORT", "MYCMUX_LAUNCH_ACCOUNT"];

/** A record from disk. Unknown fields are dropped; a broken record is skipped. */
function parseEntry(raw: unknown): ClosedPaneEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const id = text(value.id);
  const from = (["button", "key", "sweep", "command", "window"] as const).find((name) => name === value.from);
  if (!id || !from || !Number.isFinite(value.closedAt)) return null;
  for (const key of ["cwd", "label", "agentKind", "agentSessionId"]) {
    if (value[key] !== null && typeof value[key] !== "string") return null;
  }
  const entry: ClosedPaneEntry = {
    id,
    closedAt: value.closedAt as number,
    from,
    cwd: value.cwd as string | null,
    label: value.label as string | null,
    agentKind: value.agentKind as AgentSessionKind | null,
    agentSessionId: value.agentSessionId as string | null,
  };
  if (entry.agentSessionId && !agentIdForSessionKind(entry.agentKind)) return null;
  for (const key of ["batch", "paneSessionId", "launchLabel", "displayName", "agentAccountId", "workspaceId", "workspaceName", "paneId", "tabId",
    "delegatedByTabId", "delegatedByAgentSessionId"] as const) {
    const field = text(value[key]);
    if (field !== undefined) entry[key] = field;
  }
  // Compared as a number: anything else would throw while the tab band is drawn.
  const order = text(value.order);
  if (order !== undefined && /^\d+$/.test(order)) entry.order = order;
  if (value.labelSource === "user" || value.labelSource === "ai" || value.labelSource === "launch") entry.labelSource = value.labelSource;
  if (value.displayNameSource === "auto") entry.displayNameSource = "auto";
  if (value.agentAccountId !== undefined && !entry.agentAccountId?.trim()) return null;
  if (value.lastProcess === "agy" && !entry.agentKind && !value.restartEnv) entry.lastProcess = "agy";
  if (value.restartEnv !== undefined) {
    if (!value.restartEnv || typeof value.restartEnv !== "object" || Array.isArray(value.restartEnv)) return null;
    const fields = Object.entries(value.restartEnv);
    if (!fields.every(([key, v]) => restartKeys.includes(key) && typeof v === "string")) return null;
    const env: Record<string, string> = Object.fromEntries(fields);
    if (!restartTarget(env.MYCMUX_LAUNCH_TARGET)) return null;
    entry.restartEnv = env;
  }
  if (Array.isArray(value.paneTabIds)) entry.paneTabIds = value.paneTabIds.filter((tabId): tabId is string => typeof tabId === "string");
  if (value.wasActive === true) entry.wasActive = true;
  if (typeof value.workspaceCreatedAt === "number" && Number.isSafeInteger(value.workspaceCreatedAt)
    && value.workspaceCreatedAt > 0 && value.workspaceCreatedAt <= entry.closedAt) entry.workspaceCreatedAt = value.workspaceCreatedAt;
  if (typeof value.hasTurns === "boolean") entry.hasTurns = value.hasTurns;
  if (typeof value.delegatedAt === "number") entry.delegatedAt = value.delegatedAt;
  if (value.origin && typeof value.origin === "object") entry.origin = value.origin as PaneTab["origin"];
  return entry;
}

function parseEntries(raw: readonly unknown[] | null | undefined): ClosedPaneEntry[] {
  return (raw ?? []).map(parseEntry).filter((entry): entry is ClosedPaneEntry => entry !== null);
}

function sameConversation(a: ClosedPaneEntry, b: ClosedPaneEntry): boolean {
  return !!a.agentSessionId && !!a.agentKind && b.agentSessionId === a.agentSessionId
    && b.agentKind === a.agentKind && b.agentAccountId === a.agentAccountId;
}

/** Puts one record in time order. A conversation keeps only its newest record. */
function keep(entry: ClosedPaneEntry): void {
  for (let index = closedPanes.length - 1; index >= 0; index -= 1) {
    const known = closedPanes[index];
    const sameTalk = sameConversation(entry, known);
    if (sameTalk && known.closedAt > entry.closedAt) return;
    if (known.id === entry.id || sameTalk) {
      closedPanes.splice(index, 1);
      unsent.delete(known.id);
    }
  }
  closedPanes.push(entry);
  closedPanes.sort((a, b) => a.closedAt - b.closedAt);
  if (closedPanes.length > CLOSED_PANE_LIMIT) {
    closedPanes.splice(0, closedPanes.length - CLOSED_PANE_LIMIT);
  }
  changed();
}

function applyBackendList(list: ClosedTabList | null | undefined): void {
  if (!list || !Array.isArray(list.entries) || list.revision < seenRevision) return;
  seenRevision = list.revision;
  // A backend refresh can include an older generation while its replacement is still in flight.
  const rows = [...parseEntries(list.entries), ...unsent.values()].sort((a, b) => a.closedAt - b.closedAt);
  const next: ClosedPaneEntry[] = [];
  for (let i = rows.length - 1; i >= 0 && next.length < CLOSED_PANE_LIMIT; i--) {
    const row = rows[i];
    if (!next.some(known => known.id === row.id || sameConversation(row, known))) next.push(row);
  }
  closedPanes.splice(0, closedPanes.length, ...next.reverse());
  changed();
}

/** Reads the list the backend keeps and follows it. */
export function loadClosedPanes(): Promise<boolean> {
  if (!native()) return Promise.resolve(true);
  loading ??= (async () => {
    if (!listening) {
      await listen<ClosedTabList>("closed-tabs-changed", ({ payload }) => applyBackendList(payload));
      listening = true;
    }
    const current = await inOrder(getClosedTabs);
    if (!Array.isArray(current?.entries)) throw new Error("closed_tabs_unavailable");
    applyBackendList(current);
    return true;
  })().catch(() => {
    loading = null;
    console.warn("[mycmux] could not read the closed tabs");
    return false;
  });
  return loading;
}

/** A tab that can no longer come back loses its "the user wrote here" mark. */
async function forgetEvicted(evicted: readonly unknown[] | null | undefined): Promise<void> {
  const gone = parseEntries(evicted);
  if (gone.length === 0) return;
  const [{ forgetHumanSent }, { getWindowFragments }] = await Promise.all([import("../lib/humanSent"), import("../lib/ipc")]);
  const held = new Set<string | null | undefined>(closedPanes.flatMap((entry) => [entry.paneSessionId, entry.agentSessionId]));
  const metadata = usePaneMetadataStore.getState().metadata;
  for (const workspace of useWorkspaceListStore.getState().workspaces) {
    for (const pane of workspace.panes) for (const tab of pane.tabs) {
      held.add(tab.sessionId).add(tab.agentSessionId).add(metadata[tab.sessionId]?.agentSessionId);
    }
  }
  for (const fragment of await getWindowFragments()) {
    for (const workspace of fragment.workspaces) for (const pane of workspace.panes) for (const tab of pane.tabs ?? []) {
      held.add(tab.session_id).add(tab.agent_session_id);
    }
  }
  const ids = gone.flatMap((entry) => [entry.paneSessionId, entry.agentSessionId])
    .filter((id): id is string => !!id && !held.has(id));
  if (ids.length > 0) forgetHumanSent(ids);
}

function flushClosedPanes(): void {
  flushScheduled = false;
  const entries = [...unsent.values()].filter((entry) => !sending.has(entry.id));
  if (entries.length === 0) return;
  for (const entry of entries) sending.add(entry.id);
  void inOrder(async () => {
    try {
      const evicted = await addClosedTabs(entries);
      for (const entry of entries) unsent.delete(entry.id);
      void forgetEvicted(evicted).catch(() => {});
    } catch {
      // An idle window may never get another gesture before a forced quit.
      if (retryTimer === undefined) {
        console.warn("[mycmux] could not save the closed tabs");
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          flushClosedPanes();
        }, 2_000);
      }
    } finally {
      for (const entry of entries) sending.delete(entry.id);
      if (unsent.size === 0 && retryTimer !== undefined) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
    }
  });
}

function send(entry: ClosedPaneEntry): void {
  if (!native()) return;
  unsent.set(entry.id, entry);
  if (flushScheduled) return;
  flushScheduled = true;
  // After the current turn, so that one gesture is one write and carries its trial order.
  void Promise.resolve().then(flushClosedPanes);
}

type ClosedFields = Omit<ClosedPaneEntry, "id" | "closedAt">;

function makeClosedEntry(fields: ClosedFields): ClosedPaneEntry {
  lastClosedAt = Math.max(Date.now(), lastClosedAt + 1);
  return Object.fromEntries(
    Object.entries({ id: crypto.randomUUID(), closedAt: lastClosedAt, ...fields }).filter(([, value]) => value !== undefined),
  ) as unknown as ClosedPaneEntry;
}

function recordEntry(entry: ClosedPaneEntry): string {
  void loadClosedPanes();
  keep(entry);
  send(entry);
  return entry.id;
}

/** A window must not disappear while it still owns the only copy. */
export async function closedPanesSaved(): Promise<void> {
  flushClosedPanes();
  await queue;
  if (unsent.size > 0) throw new Error("closed_tabs_unsent");
}

/**
 * Takes entries off the list to reopen them. Two windows asking for the same one
 * get it only once, so the answer can be shorter than the request.
 */
export async function claimClosedPanes(ids: readonly string[]): Promise<ClosedPaneEntry[]> {
  await loadClosedPanes();
  let found = closedPanes.filter((entry) => ids.includes(entry.id));
  if (native() && ids.length > 0) {
    flushClosedPanes();
    found = await inOrder(async () => {
      if (ids.some((id) => unsent.has(id))) throw new Error("closed_tabs_unsent");
      const taken = await takeClosedTabs([...ids]);
      if (!Array.isArray(taken)) throw new Error("closed_tabs_unavailable");
      return parseEntries(taken);
    });
  }
  for (let index = closedPanes.length - 1; index >= 0; index -= 1) {
    if (ids.includes(closedPanes[index].id)) closedPanes.splice(index, 1);
  }
  for (const id of ids) unsent.delete(id);
  changed();
  return ids.flatMap((id) => found.filter((entry) => entry.id === id));
}

/** For claimed entries that could not be reopened: they go back where they were. */
export function returnClosedPanes(entries: readonly ClosedPaneEntry[]): void {
  for (const entry of entries) {
    keep(entry);
    send(entry);
  }
}

// ---- recording ---------------------------------------------------------------

function firstNonEmpty(...values: Array<string | null | undefined>): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) {
      return value;
    }
  }
  return null;
}

/** A known CLI can be shown even before it has a conversation to resume. */
export function resolveClosedAgentSession(
  pane: Pane,
  tab: PaneTab | undefined,
  metadata: Record<string, PaneMetadata>,
): Pick<ClosedPaneEntry, "agentKind" | "agentSessionId"> {
  const tabMetadata = tab ? metadata[tab.sessionId] : undefined;
  const canUsePaneFallback = !tab || tab.id === pane.activeTabId || tab.sessionId === pane.sessionId;
  const paneMetadata = canUsePaneFallback ? metadata[pane.sessionId] : undefined;
  const legacyClaudeSessionId = firstNonEmpty(
    tabMetadata?.claudeSessionId,
    tab?.claudeSessionId,
    paneMetadata?.claudeSessionId,
    canUsePaneFallback ? pane.claudeSessionId : undefined,
  );
  const agentKind = tabMetadata?.agentKind
    ?? tab?.agentKind
    ?? paneMetadata?.agentKind
    ?? (canUsePaneFallback ? pane.agentKind : undefined)
    ?? (legacyClaudeSessionId ? "claude" : null);
  const agentSessionId = firstNonEmpty(
    tabMetadata?.agentSessionId,
    tab?.agentSessionId,
    paneMetadata?.agentSessionId,
    canUsePaneFallback ? pane.agentSessionId : undefined,
    agentKind === "claude" ? legacyClaudeSessionId : undefined,
  );
  return { agentKind, agentSessionId: agentKind ? agentSessionId : null };
}

/** A shell or a CLI known by any of its launch names. */
function restartTarget(name: string | null | undefined): string | undefined {
  if (name === "shell") return name;
  const target = name === "antigravity" || name === "gemini" ? "agy" : name ?? undefined;
  return target === "claude-codex-open" || getCatalogEntry(target)?.kind === "agent" ? target : undefined;
}

/** Pane fields belong to the shown tab, never to its neighbours. */
function tabLaunchEnv(pane: Pane, tab: PaneTab | undefined) {
  return tab?.launchEnv ?? (!tab || tab.id === pane.activeTabId ? pane.launchEnv : undefined) ?? {};
}

/** Only a clean return to the shell is reported as null. */
export function cliKindAtClose(sessionId: string): string | null | undefined {
  const live = usePaneMetadataStore.getState().volatileMetadata[sessionId];
  if (!live || live.ptyAlive === false || live.liveAgentObservationKnown === false) return undefined;
  if (live.liveAgentKind != null) return live.liveAgentKind;
  return live.ptyAlive && live.liveAgentSeen && !keepConversationOnShellReturn(sessionId) ? null : undefined;
}

function resolveClosedLaunch(
  pane: Pane, tab: PaneTab | undefined, metadata: Record<string, PaneMetadata>, liveKind: string | null | undefined,
): Pick<ClosedPaneEntry, "agentKind" | "agentSessionId" | "restartEnv"> {
  const session = resolveClosedAgentSession(pane, tab, metadata);
  const saved = tabLaunchEnv(pane, tab);
  const launched = restartTarget(saved.MYCMUX_LAUNCH_TARGET);
  const running = restartTarget(liveKind);
  const plain = launched === "shell" || (!launched && (tab ?? pane).agentId === "shell");
  // The saved conversation can outlast a CLI that exited or was replaced inside a shell.
  const switched = running && running !== session.agentKind && !(running === "claude" && session.agentKind === "claude-codex");
  if (plain && !tab?.commandArgv?.length && (liveKind === null || switched)) {
    session.agentKind = null;
    session.agentSessionId = null;
  }
  if (session.agentSessionId) return session;
  // A one-shot command must neither repeat nor select a CLI by executable name.
  if (tab?.commandArgv?.length || (plain && (!running || running === "shell"))) {
    return { ...session, restartEnv: { MYCMUX_LAUNCH_TARGET: "shell" } };
  }
  const display = resolveDisplayAgentKind(session.agentKind, tab?.commandArgv, saved.MYCMUX_LAUNCH_TARGET);
  // claude-codex keeps Claude Code's screen, so it can be observed as claude.
  const target = running === "claude" && launched?.startsWith("claude-codex")
    ? launched : running ?? launched ?? restartTarget(display);
  if (!target) return session;
  const restartEnv: Record<string, string> = { MYCMUX_LAUNCH_TARGET: target };
  if (target === launched) {
    for (const key of restartKeys.slice(1)) {
      if (saved[key]) restartEnv[key] = saved[key];
    }
  }
  return { ...session, restartEnv };
}

/**
 * The tab's account belongs to the CLI it was started with. After the CLI was
 * changed inside the tab, passing it on would stop the reopened one from starting.
 */
function resolveAccount(pane: Pane, tab: PaneTab | undefined, kind: string | undefined): Pick<ClosedPaneEntry, "agentAccountId"> {
  const id = tab?.agentAccountId;
  if (id === undefined) return {};
  // Registered and imported ids retain their provider even after the launch target is stripped.
  const provider = useCliAccountStore.getState().profiles.find(profile => profile.id === id)?.provider
    ?? SWITCHABLE_PROVIDERS.find(candidate => isValidLaunchAccountId(candidate, id));
  const current = kind?.replace(/-resume$/, "");
  if (provider && current) return provider === current ? { agentAccountId: id } : {};
  const env = tabLaunchEnv(pane, tab);
  const started = (env.MYCMUX_LAUNCH_TARGET ?? env.MYCMUX_RESUME ?? env.MYCMUX_AGENT_KIND)?.replace(/-resume$/, "")
    ?? (tab?.agentId === "claude-code" ? "claude" : tab?.agentId === "codex" ? "codex" : undefined);
  return !started || !current || started === current ? { agentAccountId: id } : {};
}

/**
 * Resolve the origin workspace. Callers that already hold the workspace pass it
 * explicitly (workspace close pushes entries for a workspace that is about to
 * disappear); everyone else — pane close, tab-pill ×, tab sweep — gets it
 * looked up from the live store so no close path has to be threaded manually.
 */
function resolveOrigin(pane: Pane, origin?: ClosedPaneOrigin): Pick<
  ClosedPaneEntry,
  "workspaceId" | "workspaceName"
> {
  let workspaceId = origin?.workspaceId ?? null;
  let workspaceName = origin?.workspaceName ?? null;
  if (!workspaceId) {
    const owner = useWorkspaceListStore
      .getState()
      .workspaces.find((workspace) => workspace.panes.some((candidate) => candidate.id === pane.id));
    if (owner) {
      workspaceId = owner.id;
      workspaceName = workspaceName ?? owner.name;
    }
  }
  if (!workspaceId) return {};
  return workspaceName ? { workspaceId, workspaceName } : { workspaceId };
}

/** Where the tab sat, and who started it, so that reopening can put both back. */
function resolvePlace(pane: Pane, tab: PaneTab | undefined): Partial<ClosedPaneEntry> {
  if (!tab) return { paneId: pane.id };
  return {
    paneId: pane.id,
    tabId: tab.id,
    paneTabIds: pane.tabs.map((sibling) => sibling.id),
    wasActive: tab.id === pane.activeTabId || undefined,
    delegatedByTabId: tab.delegatedByTabId,
    delegatedByAgentSessionId: tab.delegatedByAgentSessionId,
    delegatedAt: tab.delegatedAt,
    origin: tab.origin,
  };
}

function restorableTerminal(tab: PaneTab): boolean {
  return isRestorableTab(tab) && (tab.type === undefined || tab.type === "terminal");
}

function closedPaneProcesses(pane: Pane): ClosedPaneProcessTarget[] {
  const { metadata, volatileMetadata } = usePaneMetadataStore.getState();
  const tabs = pane.tabs.length > 0 ? pane.tabs.filter(restorableTerminal)
    : [{ sessionId: pane.sessionId, agentId: pane.agentId, label: pane.label, type: "terminal" as const }];
  return tabs.map((tab) => ({
    paneSessionId: tab.sessionId,
    label: getTabDisplayLabel(tab, true, metadata, volatileMetadata),
  }));
}

function closedEntry(pane: Pane, tab: PaneTab | undefined, origin: ClosedPaneOrigin | undefined, context: CloseContext) {
  const { metadata } = usePaneMetadataStore.getState();
  const { beforeStop, ...source } = context;
  const session = tab?.sessionId ?? pane.sessionId;
  const liveKind = beforeStop ? beforeStop.get(session) : tab && cliKindAtClose(session);
  const agentSession = resolveClosedLaunch(pane, tab, metadata, liveKind);
  const shown = !tab || tab.id === pane.activeTabId;
  const owner = resolveOrigin(pane, origin);
  return makeClosedEntry({
    ...resolvePlace(pane, tab),
    ...source,
    paneSessionId: session,
    cwd: firstNonEmpty(metadata[session]?.cwd, tab?.cwd, shown ? pane.cwd : null),
    // A rearranged pane can be titled after a tab's display name.
    label: firstNonEmpty(tab ? tab.label : pane.label),
    ...(tab?.labelSource ? { labelSource: tab.labelSource } : {}),
    ...(tab?.launchLabel ? { launchLabel: tab.launchLabel } : {}),
    displayName: tab?.displayName,
    displayNameSource: tab?.displayNameSource,
    ...agentSession,
    lastProcess: !agentSession.agentKind && !agentSession.restartEnv && tab?.lastProcess === "agy" ? "agy" : undefined,
    ...resolveAccount(pane, tab, agentSession.agentKind ?? agentSession.restartEnv?.MYCMUX_LAUNCH_TARGET),
    ...owner,
    ...(tab && agentSession.agentKind === "grok" && agentSession.agentSessionId ? {
      workspaceCreatedAt: useWorkspaceListStore.getState().workspaces.find(w => w.id === owner.workspaceId)?.createdAt,
      hasTurns: hasSentTurn(tab.turnMarks) || hasSentTurn(getTurnMarkPersistSnapshot(session)),
    } : {}),
  });
}

/** One entry, for the tab the pane was showing. */
export function pushClosedPane(pane: Pane, origin?: ClosedPaneOrigin, context: CloseContext = { from: "button" }): void {
  scheduleClosedPaneLeftoverCheck(closedPaneProcesses(pane));
  const active = pane.tabs.find((tab) => tab.id === pane.activeTabId) ?? pane.tabs[0];
  if (!active || (!active.ephemeral && restorableTerminal(active))) recordEntry(closedEntry(pane, active, origin, context));
}

export function pushClosedTab(pane: Pane, tab: PaneTab, origin?: ClosedPaneOrigin, context: CloseContext = { from: "button" }): void {
  if (!restorableTerminal(tab)) return;
  const { metadata, volatileMetadata } = usePaneMetadataStore.getState();
  scheduleClosedPaneLeftoverCheck([{
    paneSessionId: tab.sessionId,
    label: getTabDisplayLabel(tab, true, metadata, volatileMetadata),
  }]);
  if (!tab.ephemeral) recordEntry(closedEntry(pane, tab, origin, context));
}

/** Every tab of a pane that closes as a whole; the one it showed comes back first. */
export function pushClosedPaneTabs(pane: Pane, context: CloseContext): void {
  if (pane.tabs.length === 0) {
    pushClosedPane(pane, undefined, context);
    return;
  }
  const shown = (tab: PaneTab) => Number(tab.id === pane.activeTabId);
  for (const tab of pane.tabs.filter(restorableTerminal).sort((a, b) => shown(a) - shown(b))) {
    pushClosedTab(pane, tab, undefined, context);
  }
}

export interface ClosedWorkspaceTabRef {
  pane: Pane;
  tab: PaneTab;
}

/**
 * Pick which tabs of a closing workspace get recorded, in **push order**:
 * index 0 is pushed first, so the last element ends up on top of the LIFO
 * stack and is what the first Ctrl+Shift+T brings back.
 *
 * Ranking (most recently used first, before the order is reversed for push):
 *   1. the focused pane (the one holding `activeSessionId`) — its focused tab,
 *      then its active tab,
 *   2. each remaining pane's active tab in layout order,
 *   3. the remaining background tabs in (pane, tab) order.
 * The list is then truncated to `limit` — see CLOSED_WORKSPACE_BULK_LIMIT.
 */
export function selectClosedWorkspaceTabs(
  workspace: Workspace,
  activeSessionId?: string | null,
  limit: number = CLOSED_WORKSPACE_BULK_LIMIT,
): ClosedWorkspaceTabRef[] {
  if (limit <= 0) return [];
  const focusedPane = activeSessionId
    ? workspace.panes.find(
        (pane) =>
          pane.sessionId === activeSessionId
          || pane.tabs.some((tab) => tab.sessionId === activeSessionId),
      )
    : undefined;
  const panesByRecency = focusedPane
    ? [focusedPane, ...workspace.panes.filter((pane) => pane.id !== focusedPane.id)]
    : workspace.panes;

  const ranked: ClosedWorkspaceTabRef[] = [];
  const seen = new Set<string>();
  const take = (pane: Pane, tab: PaneTab | undefined): void => {
    if (!tab || tab.ephemeral || seen.has(tab.id) || !restorableTerminal(tab)) return;
    seen.add(tab.id);
    ranked.push({ pane, tab });
  };

  for (const pane of panesByRecency) {
    const focusedTab = pane === focusedPane && activeSessionId
      ? pane.tabs.find((tab) => tab.sessionId === activeSessionId)
      : undefined;
    take(pane, focusedTab);
    take(pane, pane.tabs.find((tab) => tab.id === pane.activeTabId));
  }
  for (const pane of panesByRecency) {
    for (const tab of pane.tabs) take(pane, tab);
  }

  return ranked.slice(0, limit).reverse();
}

/**
 * Record a whole workspace's panes/tabs before it is removed. Returns how many
 * entries were pushed.
 */
export function pushClosedWorkspace(
  workspace: Workspace,
  activeSessionId?: string | null,
  context: CloseContext = { from: "button" },
): number {
  // The notification checks every closed terminal, independently of the undo cap.
  scheduleClosedPaneLeftoverCheck(workspace.panes.flatMap(closedPaneProcesses));
  const selection = selectClosedWorkspaceTabs(workspace, activeSessionId);
  const origin: ClosedPaneOrigin = { workspaceId: workspace.id, workspaceName: workspace.name };
  for (const { pane, tab } of selection) {
    recordEntry(closedEntry(pane, tab, origin, context));
  }
  return selection.length;
}

/**
 * A whole window is closing: every tab it holds, the shown ones on top, up to
 * the same half of the list as a workspace close. It reads them now, while their
 * details are still there. Call the result once the close can no longer be
 * called off; it returns the ids it recorded.
 */
export function prepareClosedWindow(
  workspaces: readonly Workspace[],
  activeWorkspaceId: string | null,
  activeSessionId: string | null,
) {
  type Ref = { workspace: Workspace; pane: Pane; tab?: PaneTab };
  const shown: Ref[] = [];
  const behind: Ref[] = [];
  const leftovers: ClosedPaneProcessTarget[] = [];
  const active = (workspace: Workspace) => Number(workspace.id === activeWorkspaceId);
  for (const workspace of [...workspaces].sort((a, b) => active(b) - active(a))) {
    for (const pane of workspace.panes) {
      leftovers.push(...closedPaneProcesses(pane));
      if (pane.tabs.length === 0) shown.push({ workspace, pane });
    }
    for (const ref of selectClosedWorkspaceTabs(workspace, activeSessionId, Infinity).reverse()) {
      (ref.tab.id === ref.pane.activeTabId ? shown : behind).push({ ...ref, workspace });
    }
  }
  const entries = [...shown, ...behind].slice(0, CLOSED_WORKSPACE_BULK_LIMIT).reverse()
    .map(({ workspace, pane, tab }) => closedEntry(pane, tab,
      { workspaceId: workspace.id, workspaceName: workspace.name }, { from: "window" }));
  const checkLeftovers = () => scheduleClosedPaneLeftoverCheck(leftovers);
  return Object.assign(() => {
    checkLeftovers();
    return entries.map(recordEntry);
  }, { entries, checkLeftovers });
}

export function peekClosedPane(): ClosedPaneEntry | null {
  void loadClosedPanes();
  return closedPanes[closedPanes.length - 1] ?? null;
}

/** For tests only: drops the newest entry of this window's copy, not of the kept list. */
export function popClosedPane(): ClosedPaneEntry | null {
  const entry = closedPanes.pop() ?? null;
  if (entry) unsent.delete(entry.id);
  return entry;
}

export function getClosedPaneCount(): number {
  return closedPanes.length;
}

/** Oldest first. */
export function getClosedPaneEntries(): readonly ClosedPaneEntry[] {
  return closedPanes.map((entry) => {
    const row = { ...entry };
    // The list treats a restart target as a lost conversation. Only the claim needs shell mode.
    if (row.restartEnv?.MYCMUX_LAUNCH_TARGET === "shell") delete row.restartEnv;
    return row;
  });
}
