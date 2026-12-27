import { dashboardDraftOwner, discardArtifactDrafts, hasDirtyArtifactDrafts, pendingArtifactDiscard } from "./artifactDraftStore";
import { confirm } from "../lib/appConfirmation";
import { create } from "zustand";
import { shallow } from "zustand/shallow";
import { dashboardStrings } from "../components/dashboard/dashboardStrings";
import type { ArtifactSourceKind } from "../types";
import { sameArtifactPath, sourceKindFromPath, sourceKindLabel } from "../lib/artifactSourceKind";
import { useToastStore } from "./toastStore";

export type DashboardStateFilter = "needsHuman" | "running" | "noUpdate" | "done";

export const DASHBOARD_MINIMAP_DEFAULT_WIDTH = 336;
export const DASHBOARD_COMPACT_SIDE_WIDTH = 208;
export const DASHBOARD_MINIMAP_MIN_WIDTH = DASHBOARD_COMPACT_SIDE_WIDTH;
export const DASHBOARD_MINIMAP_MAX_VIEWPORT_RATIO = 0.45;
export const DASHBOARD_SESSION_LIST_WIDTH = 256;
export const DASHBOARD_SESSION_LIST_COLLAPSED_WIDTH = 32;
export const DASHBOARD_MINIMAP_COLLAPSED_WIDTH = DASHBOARD_SESSION_LIST_COLLAPSED_WIDTH;
export const DASHBOARD_MINIMAP_RESIZER_WIDTH = 8;
export const DASHBOARD_CHAT_MIN_WIDTH = 360;
export const DASHBOARD_CHAT_READING_MIN_WIDTH = 520;

/** Null means automatic sizing. Never save a width derived from a smaller host. */
export function dashboardPanelWidths(
  width: number, preferredMinimapWidth: number | null, sessionListCollapsed = false, minimapCollapsed = false,
) {
  const automatic = preferredMinimapWidth === null || !Number.isFinite(preferredMinimapWidth);
  const preferredMap = minimapCollapsed ? DASHBOARD_MINIMAP_COLLAPSED_WIDTH
    : automatic ? DASHBOARD_MINIMAP_DEFAULT_WIDTH
      : clampDashboardMinimapWidth(preferredMinimapWidth, width, sessionListCollapsed);
  const handleWidth = minimapCollapsed ? 0 : DASHBOARD_MINIMAP_RESIZER_WIDTH;
  const compact = width > 0 && width - dashboardSessionListWidth(sessionListCollapsed) - preferredMap
    - handleWidth < DASHBOARD_CHAT_READING_MIN_WIDTH;
  const sessionListWidth = dashboardSessionListWidth(sessionListCollapsed, compact);
  const minimapWidth = compact && automatic && !minimapCollapsed ? DASHBOARD_COMPACT_SIDE_WIDTH : preferredMap;
  const chatWidth = Math.max(DASHBOARD_CHAT_MIN_WIDTH, width - sessionListWidth - minimapWidth - handleWidth);
  return { sessionListWidth, minimapWidth, compact, chatWidth };
}

export const DASHBOARD_MINIMAP_STORAGE_KEY = "mycmux:dashboard-minimap-width";
export const DASHBOARD_MINIMAP_COLLAPSED_STORAGE_KEY = "mycmux:dashboard-minimap-collapsed";
export const DASHBOARD_SESSION_LIST_COLLAPSED_STORAGE_KEY = "mycmux:dashboard-session-list-collapsed";
export const DASHBOARD_CHAT_COLUMN_LIMIT_MIN = 1;
export const DASHBOARD_CHAT_COLUMN_LIMIT_MAX = 5;
export const DASHBOARD_CHAT_COLUMN_LIMIT_DEFAULT = 3;
export const DASHBOARD_CHAT_COLUMN_LIMIT_STORAGE_KEY = "mycmux:dashboard-chat-column-limit";
export const DASHBOARD_CHAT_COLUMN_PINS_STORAGE_KEY = "mycmux:dashboard-chat-column-pins";
export const DASHBOARD_INBOX_COLUMN_ID = "__mycmux_report_inbox__";
export const DASHBOARD_PREVIEW_COLUMN_ID = dashboardDraftOwner;

export type DashboardPreviewSource = {
  previewPath: string;
  sourcePath?: string;
  sourceKind?: ArtifactSourceKind;
};

export type DashboardPreviewColumn = {
  htmlPath: string;
  sourcePath: string;
  sourceKind: ArtifactSourceKind;
  previewPath: string;
  reloadKey: number;
  isDirty: boolean;
  label: string;
};

export type DashboardUserTurnRequestPayload =
  | { kind: "step"; delta: -1 | 1 }
  | { kind: "label"; label: string }
  | { kind: "latest" }
  | { kind: "first" }
  | { kind: "images" };

/** One-shot request: ChatTranscript claims it on mount/update and scrolls. */
export type DashboardUserTurnRequest = DashboardUserTurnRequestPayload & {
  tabId: string;
  seq: number;
};

function isValidUserTurnPayload(payload: DashboardUserTurnRequestPayload): boolean {
  if (payload.kind === "step") return payload.delta === -1 || payload.delta === 1;
  if (payload.kind === "label") return payload.label.trim().length > 0;
  return payload.kind === "latest" || payload.kind === "first" || payload.kind === "images";
}

function viewportWidth(): number {
  return typeof window === "undefined" ? 0 : window.innerWidth;
}

export function dashboardSessionListWidth(collapsed = false, compact = false): number {
  if (collapsed) return DASHBOARD_SESSION_LIST_COLLAPSED_WIDTH;
  return compact ? DASHBOARD_COMPACT_SIDE_WIDTH : DASHBOARD_SESSION_LIST_WIDTH;
}

export function dashboardMinimapMaxWidth(width = viewportWidth(), collapsed = false): number {
  const ratioMaximum = Math.floor(width * DASHBOARD_MINIMAP_MAX_VIEWPORT_RATIO);
  // A wider map can switch the list to compact. Use its width at the limit
  // so dragging through the 520px reading threshold never locks the handle.
  const readableChatMaximum = Math.floor(width
    - dashboardSessionListWidth(collapsed, true)
    - DASHBOARD_MINIMAP_RESIZER_WIDTH
    - DASHBOARD_CHAT_MIN_WIDTH);
  return Math.max(DASHBOARD_MINIMAP_MIN_WIDTH, Math.min(ratioMaximum, readableChatMaximum));
}

export function clampDashboardMinimapWidth(value: number, width = viewportWidth(), collapsed = false): number {
  const safeValue = Number.isFinite(value) ? Math.round(value) : DASHBOARD_MINIMAP_DEFAULT_WIDTH;
  return Math.max(DASHBOARD_MINIMAP_MIN_WIDTH, Math.min(dashboardMinimapMaxWidth(width, collapsed), safeValue));
}

export function clampDashboardChatColumnLimit(value: number): number {
  if (!Number.isFinite(value)) return DASHBOARD_CHAT_COLUMN_LIMIT_DEFAULT;
  return Math.max(
    DASHBOARD_CHAT_COLUMN_LIMIT_MIN,
    Math.min(DASHBOARD_CHAT_COLUMN_LIMIT_MAX, Math.round(value)),
  );
}

function readStoredPanelCollapsed(key: string, fallback = false): boolean {
  try {
    const value = window.localStorage.getItem(key);
    return value === null ? fallback : value === "true";
  } catch {
    return fallback;
  }
}

function narrowTalkWindow(): boolean {
  const width = viewportWidth();
  return width > 0 && width < DASHBOARD_COMPACT_SIDE_WIDTH + DASHBOARD_CHAT_MIN_WIDTH + DASHBOARD_MINIMAP_COLLAPSED_WIDTH;
}

let dashboardPreferencesPersistent = true;

function persistPanelCollapsed(key: string, collapsed: boolean): void {
  if (!dashboardPreferencesPersistent) return;
  try {
    window.localStorage.setItem(key, collapsed ? "true" : "false");
  } catch {
    // Client-local dashboard preferences are best-effort in restricted WebViews.
  }
}

function readStoredMinimapWidth(): number | null {
  try {
    const stored = window.localStorage.getItem(DASHBOARD_MINIMAP_STORAGE_KEY);
    if (!stored?.trim() || !Number.isFinite(Number(stored))) return null;
    return Math.max(DASHBOARD_MINIMAP_MIN_WIDTH, Math.round(Number(stored)));
  } catch {
    return null;
  }
}

function persistMinimapWidth(width: number): void {
  if (!dashboardPreferencesPersistent) return;
  try {
    window.localStorage.setItem(DASHBOARD_MINIMAP_STORAGE_KEY, String(width));
  } catch {
    // Client-local dashboard preferences are best-effort in restricted WebViews.
  }
}

function readStoredChatColumnLimit(): number {
  try {
    const stored = window.localStorage.getItem(DASHBOARD_CHAT_COLUMN_LIMIT_STORAGE_KEY);
    return stored === null ? DASHBOARD_CHAT_COLUMN_LIMIT_DEFAULT : clampDashboardChatColumnLimit(Number(stored));
  } catch {
    return DASHBOARD_CHAT_COLUMN_LIMIT_DEFAULT;
  }
}

function persistChatColumnLimit(limit: number): void {
  if (!dashboardPreferencesPersistent) return;
  try {
    window.localStorage.setItem(DASHBOARD_CHAT_COLUMN_LIMIT_STORAGE_KEY, String(limit));
  } catch {
    // Client-local dashboard preferences are best-effort in restricted WebViews.
  }
}

function readStoredChatColumnPins(): string[] {
  try {
    const stored = window.localStorage.getItem(DASHBOARD_CHAT_COLUMN_PINS_STORAGE_KEY);
    if (stored === null) return [];
    const parsed = JSON.parse(stored);
    if (!Array.isArray(parsed)) return [];
    return normalizeChatColumns(parsed.filter((tabId): tabId is string => typeof tabId === "string"));
  } catch {
    return [];
  }
}

function persistChatColumnPins(tabIds: readonly string[]): void {
  if (!dashboardPreferencesPersistent) return;
  try {
    window.localStorage.setItem(DASHBOARD_CHAT_COLUMN_PINS_STORAGE_KEY, JSON.stringify(tabIds));
  } catch {
    // Client-local dashboard preferences are best-effort in restricted WebViews.
  }
}

function notifyChatColumnOpenBlocked(): void {
  useToastStore.getState().pushToast(dashboardStrings.chatColumnOpenBlocked, "warning");
}

export function isDashboardInboxColumn(tabId: string | null | undefined): boolean {
  return tabId === DASHBOARD_INBOX_COLUMN_ID;
}

export function isDashboardPreviewColumn(tabId: string | null | undefined): boolean {
  return tabId === DASHBOARD_PREVIEW_COLUMN_ID;
}

export function isDashboardSpecialColumn(tabId: string | null | undefined): boolean {
  return isDashboardInboxColumn(tabId) || isDashboardPreviewColumn(tabId);
}

export function dashboardReportInboxOpen(tabIds: readonly string[]): boolean {
  return tabIds.includes(DASHBOARD_INBOX_COLUMN_ID);
}

function normalizeDashboardPreviewPath(path: string): string {
  return path.replace(/\\/g, "/");
}

function dashboardPreviewSourceKind(path: string, kind?: ArtifactSourceKind): ArtifactSourceKind {
  return kind ?? sourceKindFromPath(path);
}

function dashboardPreviewLabel(sourcePath: string, sourceKind: ArtifactSourceKind): string {
  const fileLeaf = sourcePath.split(/[\\/]/).pop() || "artifact";
  return `${sourceKindLabel(sourceKind)} ${fileLeaf}`;
}

function normalizeDashboardPreviewSource(info: DashboardPreviewSource): Omit<DashboardPreviewColumn, "reloadKey" | "isDirty"> {
  const previewPath = normalizeDashboardPreviewPath(info.previewPath);
  const sourcePath = normalizeDashboardPreviewPath(info.sourcePath ?? info.previewPath);
  const sourceKind = dashboardPreviewSourceKind(sourcePath, info.sourceKind);
  return {
    htmlPath: previewPath,
    sourcePath,
    sourceKind,
    previewPath,
    label: dashboardPreviewLabel(sourcePath, sourceKind),
  };
}

type ColumnChange = Partial<DashboardViewState> & Pick<DashboardViewState, "chatColumnTabIds" | "pinnedChatColumnTabIds">;
let previewDiscardPending = false;

// Clean actions must complete synchronously. Keep the whole change, including
// saved pins, the column limit and any turn request, behind the same answer.
function applyColumnChange(state: DashboardViewState, next: ColumnChange): ColumnChange | null {
  const drop = state.chatColumnTabIds.includes(DASHBOARD_PREVIEW_COLUMN_ID)
    && !next.chatColumnTabIds.includes(DASHBOARD_PREVIEW_COLUMN_ID);
  const discard = drop || !!next.previewColumn;
  const commit = () => {
    if (next.pinnedChatColumnTabIds.length !== state.pinnedChatColumnTabIds.length) {
      persistChatColumnPins(next.pinnedChatColumnTabIds);
    }
    if (next.chatColumnLimit !== undefined) persistChatColumnLimit(next.chatColumnLimit);
    if (discard) discardArtifactDrafts([dashboardDraftOwner]);
    return drop && state.previewColumn
      ? { ...next, previewColumn: { ...state.previewColumn, isDirty: false } }
      : next;
  };
  if (!discard) return commit();
  if (previewDiscardPending) return null;
  const pending = pendingArtifactDiscard([dashboardDraftOwner]);
  if (!state.previewColumn?.isDirty && !pending.revisions.size) return commit();

  previewDiscardPending = true;
  void confirm(`「${state.previewColumn?.label ?? pending.files}」の未保存の変更を破棄しますか？`, {
    title: "資料の編集", kind: "warning", okLabel: "破棄する", cancelLabel: "キャンセル",
  }).then(accepted => {
    previewDiscardPending = false;
    if (!accepted || !pending.accept()) return;
    const current = useDashboardViewStore.getState();
    // Opening a tab also opens the dashboard, and restoring dialog focus can
    // reselect the same column. Neither should invalidate this gesture.
    if ((state.open && !current.open) || !shallow(state.chatColumnTabIds, current.chatColumnTabIds)
      || !shallow({ ...state, open: current.open, chatColumnTabIds: current.chatColumnTabIds }, current)) return;
    if (next.selectedTabId && !state.chatColumnTabIds.includes(next.selectedTabId)
      && current.chatColumnIdFilter?.(next.selectedTabId) === false) return;
    useDashboardViewStore.setState(commit());
  }, () => { previewDiscardPending = false; });
  return null;
}

/** Deduplicate open chat columns. Truncation lives in `trimChatColumns`. */
export function normalizeChatColumns(tabIds: readonly string[], _limit?: number): string[] {
  const normalized: string[] = [];
  for (const tabId of tabIds) {
    if (tabId && !normalized.includes(tabId)) normalized.push(tabId);
  }
  return normalized;
}

export function findChatColumnEvictionIndex(
  tabIds: readonly string[],
  pinnedTabIds: readonly string[],
  activeTabId: string | null,
): number {
  const pinned = new Set(pinnedTabIds);
  return tabIds.findIndex((tabId) => !pinned.has(tabId) && tabId !== activeTabId);
}

export function canOpenAdditionalChatColumn(
  tabIds: readonly string[],
  limit: number,
  pinnedTabIds: readonly string[],
  activeTabId: string | null,
): boolean {
  const unique = normalizeChatColumns(tabIds);
  if (unique.length < clampDashboardChatColumnLimit(limit)) return true;
  if (findChatColumnEvictionIndex(unique, pinnedTabIds, activeTabId) >= 0) return true;
  return unique.length === 1 && !pinnedTabIds.includes(unique[0]!);
}

/** Evict the oldest unpinned, non-active column until `limit` is met. */
export function trimChatColumns(
  tabIds: readonly string[],
  limit: number,
  pinnedTabIds: readonly string[],
  activeTabId: string | null,
): string[] {
  const unique = normalizeChatColumns(tabIds);
  const safeLimit = clampDashboardChatColumnLimit(limit);
  if (unique.length <= safeLimit) return unique;
  const next = [...unique];
  while (next.length > safeLimit) {
    const evictIndex = findChatColumnEvictionIndex(next, pinnedTabIds, activeTabId);
    if (evictIndex < 0) break;
    next.splice(evictIndex, 1);
  }
  return next;
}

function openChatColumnWithEviction(
  tabIds: readonly string[],
  tabId: string,
  limit: number,
  pinnedTabIds: readonly string[],
  activeTabId: string | null,
  insertIndex?: number,
): string[] | null {
  const unique = normalizeChatColumns(tabIds);
  if (unique.includes(tabId)) return unique;
  const next = [...unique];
  let slot = insertIndex;
  if (next.length >= clampDashboardChatColumnLimit(limit)) {
    let evictIndex = findChatColumnEvictionIndex(next, pinnedTabIds, activeTabId);
    // Limit 1 has no inactive column. Replace the lone unpinned column so a
    // click can still switch sessions. Mixed pinned+active stays blocked.
    if (evictIndex < 0 && next.length === 1 && !pinnedTabIds.includes(next[0]!)) {
      evictIndex = 0;
    }
    if (evictIndex < 0) return null;
    next.splice(evictIndex, 1);
    if (slot !== undefined && evictIndex < slot) slot -= 1;
  }
  if (slot === undefined) next.push(tabId);
  else next.splice(Math.min(Math.max(slot, 0), next.length), 0, tabId);
  return next;
}

function syncPinnedChatColumns(pinnedTabIds: readonly string[], remainingTabIds: readonly string[]): string[] {
  const remaining = new Set(remainingTabIds);
  return pinnedTabIds.filter((tabId) => remaining.has(tabId));
}

function withPinnedSync<T extends { chatColumnTabIds: string[] }>(
  pinnedTabIds: readonly string[],
  next: T,
): T & { pinnedChatColumnTabIds: string[] } {
  const pinnedChatColumnTabIds = syncPinnedChatColumns(pinnedTabIds, next.chatColumnTabIds);
  return { ...next, pinnedChatColumnTabIds };
}

function activeChatColumnIndex(tabIds: readonly string[], activeColumn: number): number {
  if (!tabIds.length) return 0;
  if (!Number.isInteger(activeColumn)) return 0;
  return Math.max(0, Math.min(tabIds.length - 1, activeColumn));
}

function currentActiveTabId(tabIds: readonly string[], activeColumn: number): string | null {
  return tabIds[activeChatColumnIndex(tabIds, activeColumn)] ?? null;
}

function columnSnapshot(
  tabIds: readonly string[],
  activeColumn: number,
  limit: number,
  pinnedTabIds: readonly string[],
): {
  selectedTabId: string | null;
  chatColumnTabIds: string[];
  activeChatColumn: number;
  pinnedChatColumnTabIds: string[];
} {
  const unique = normalizeChatColumns(tabIds);
  const activeTabId = currentActiveTabId(unique, activeColumn);
  const chatColumnTabIds = trimChatColumns(unique, limit, pinnedTabIds, activeTabId);
  const activeChatColumn = activeTabId && chatColumnTabIds.includes(activeTabId)
    ? chatColumnTabIds.indexOf(activeTabId)
    : 0;
  const pinnedChatColumnTabIds = syncPinnedChatColumns(pinnedTabIds, chatColumnTabIds);
  return {
    chatColumnTabIds,
    activeChatColumn,
    selectedTabId: chatColumnTabIds[activeChatColumn] ?? null,
    pinnedChatColumnTabIds,
  };
}

function applyFocusChatColumn(
  state: Pick<DashboardViewState, "chatColumnTabIds" | "chatColumnLimit" | "activeChatColumn" | "pinnedChatColumnTabIds">,
  tabId: string | null,
  notifyBlocked = true,
): Pick<DashboardViewState, "selectedTabId" | "chatColumnTabIds" | "activeChatColumn" | "pinnedChatColumnTabIds"> {
  if (!tabId) {
    return { selectedTabId: null, chatColumnTabIds: [], activeChatColumn: 0, pinnedChatColumnTabIds: [] };
  }
  const chatColumnTabIds = normalizeChatColumns(state.chatColumnTabIds);
  const existingIndex = chatColumnTabIds.indexOf(tabId);
  if (existingIndex >= 0) {
    return { selectedTabId: tabId, chatColumnTabIds, activeChatColumn: existingIndex, pinnedChatColumnTabIds: state.pinnedChatColumnTabIds };
  }
  const next = openChatColumnWithEviction(
    chatColumnTabIds,
    tabId,
    state.chatColumnLimit,
    state.pinnedChatColumnTabIds,
    currentActiveTabId(chatColumnTabIds, state.activeChatColumn),
  );
  if (!next) {
    if (notifyBlocked) notifyChatColumnOpenBlocked();
    return {
      selectedTabId: currentActiveTabId(chatColumnTabIds, state.activeChatColumn),
      chatColumnTabIds,
      activeChatColumn: activeChatColumnIndex(chatColumnTabIds, state.activeChatColumn),
      pinnedChatColumnTabIds: state.pinnedChatColumnTabIds,
    };
  }
  return withPinnedSync(state.pinnedChatColumnTabIds, {
    selectedTabId: tabId,
    chatColumnTabIds: next,
    activeChatColumn: Math.max(0, next.indexOf(tabId)),
  });
}

function applyToggleChatColumn(
  state: Pick<DashboardViewState, "chatColumnTabIds" | "activeChatColumn" | "chatColumnLimit" | "pinnedChatColumnTabIds">,
  tabId: string,
): Pick<DashboardViewState, "selectedTabId" | "chatColumnTabIds" | "activeChatColumn" | "pinnedChatColumnTabIds"> {
  const chatColumnTabIds = normalizeChatColumns(state.chatColumnTabIds);
  const existingIndex = chatColumnTabIds.indexOf(tabId);
  if (existingIndex < 0) {
    return applyFocusChatColumn(state, tabId);
  }
  const activeChatColumn = activeChatColumnIndex(chatColumnTabIds, state.activeChatColumn);
  if (existingIndex !== activeChatColumn) {
    return { selectedTabId: tabId, chatColumnTabIds, activeChatColumn: existingIndex, pinnedChatColumnTabIds: state.pinnedChatColumnTabIds };
  }
  chatColumnTabIds.splice(existingIndex, 1);
  const nextActive = activeChatColumnIndex(
    chatColumnTabIds,
    existingIndex < chatColumnTabIds.length ? existingIndex : existingIndex - 1,
  );
  return withPinnedSync(state.pinnedChatColumnTabIds, {
    selectedTabId: chatColumnTabIds[nextActive] ?? null,
    chatColumnTabIds,
    activeChatColumn: nextActive,
  });
}

export interface PendingDashboardRequest {
  tabId?: string;
  sessionId?: string;
  turn?: "latest";
  receivedAt: number;
  refreshCompletedAtReceipt?: number;
}

interface DashboardViewState {
  chatColumnIdFilter: ((tabId: string) => boolean) | null;
  setChatColumnIdFilter: (filter: ((tabId: string) => boolean) | null) => void;
  pendingDashboardRequest: PendingDashboardRequest | null;
  setPendingDashboardRequest: (request: PendingDashboardRequest | null) => void;
  open: boolean;
  /** Temporary question view when all saved chat columns are pinned. Never persisted. */
  yourTurnTabId: string | null;
  query: string;
  workspaceFilter: string | null;
  agentFilter: string | null;
  stateFilter: DashboardStateFilter | null;
  selectedTabId: string | null;
  chatColumnTabIds: string[];
  activeChatColumn: number;
  chatColumnLimit: number;
  pinnedChatColumnTabIds: string[];
  previewColumn: DashboardPreviewColumn | null;
  highlightedEventId: string | null;
  highlightedEventRequest: number;
  minimapWidth: number | null;
  minimapCollapsed: boolean;
  sessionListCollapsed: boolean;
  toggle: () => void;
  openView: () => void;
  close: () => void;
  openOrReloadPreviewColumn: (info: DashboardPreviewSource) => void;
  setPreviewDirty: (isDirty: boolean) => void;
  applyPreviewSaved: (result: { sourcePath: string; previewPath: string }) => void;
  setQuery: (query: string) => void;
  setWorkspaceFilter: (workspaceId: string | null) => void;
  setAgentFilter: (agentKind: string | null) => void;
  setStateFilter: (stateFilter: DashboardStateFilter | null) => void;
  setSelectedTabId: (tabId: string | null) => void;
  toggleChatColumn: (tabId: string) => void;
  selectConversation: (tabId: string) => void;
  focusChatColumn: (tabId: string) => void;
  replaceLauncherColumn: (launcherId: string, nextId: string) => void;
  setChatColumnLimit: (limit: number) => void;
  toggleChatColumnPin: (tabId: string) => void;
  addChatColumn: (tabId: string) => void;
  moveChatColumn: (from: number, to: number) => void;
  insertChatColumn: (tabId: string, index: number) => void;
  setActiveChatColumn: (index: number) => void;
  removeChatColumn: (index: number) => void;
  setHighlightedEventId: (eventId: string | null) => void;
  setMinimapWidth: (width: number, hostWidth?: number) => void;
  toggleMinimapCollapsed: () => void;
  toggleSessionListCollapsed: () => void;
  userTurnRequests: Record<string, DashboardUserTurnRequest>;
  userTurnRequestSeq: number;
  requestUserTurnStep: (tabId: string, delta: -1 | 1) => void;
  requestUserTurnByLabel: (tabId: string, label: string) => void;
  requestUserTurnLatest: (tabId: string) => void;
  requestConversationFirst: (tabId: string) => void;
  requestConversationImages: (tabId: string) => void;
  claimUserTurnRequest: (tabId: string, seq: number) => DashboardUserTurnRequest | null;
  openTranscriptTurnRequest: (tabId: string, payload: DashboardUserTurnRequestPayload) => boolean;
  /**
   * Queue the same turn request without opening the Dashboard, so a transcript
   * rendered inside a terminal pane can answer it where the reader already is.
   */
  queueTranscriptTurnRequest: (tabId: string, payload: DashboardUserTurnRequestPayload) => boolean;
}

export const useDashboardViewStore = create<DashboardViewState>((set, get) => ({
  chatColumnIdFilter: null,
  setChatColumnIdFilter: (chatColumnIdFilter) => set({ chatColumnIdFilter }),
  pendingDashboardRequest: null,
  setPendingDashboardRequest: (pendingDashboardRequest) => set({ pendingDashboardRequest }),
  open: false,
  yourTurnTabId: null,
  query: "",
  workspaceFilter: null,
  agentFilter: null,
  stateFilter: null,
  selectedTabId: null,
  chatColumnTabIds: [],
  activeChatColumn: 0,
  chatColumnLimit: readStoredChatColumnLimit(),
  pinnedChatColumnTabIds: readStoredChatColumnPins(),
  previewColumn: null,
  highlightedEventId: null,
  highlightedEventRequest: 0,
  minimapWidth: readStoredMinimapWidth(),
  minimapCollapsed: readStoredPanelCollapsed(DASHBOARD_MINIMAP_COLLAPSED_STORAGE_KEY, readStoredMinimapWidth() === null),
  sessionListCollapsed: readStoredPanelCollapsed(DASHBOARD_SESSION_LIST_COLLAPSED_STORAGE_KEY, narrowTalkWindow()),
  userTurnRequests: {},
  userTurnRequestSeq: 0,
  toggle: () => set((state) => ({ open: !state.open, ...(state.open ? { pendingDashboardRequest: null } : {}) })),
  openView: () => set({ open: true }),
  close: () => set({ open: false, yourTurnTabId: null, pendingDashboardRequest: null }),
  setQuery: (query) => set({ query }),
  setWorkspaceFilter: (workspaceFilter) => set({ workspaceFilter }),
  setAgentFilter: (agentFilter) => set({ agentFilter }),
  setStateFilter: (stateFilter) => set({ stateFilter }),
  setSelectedTabId: (selectedTabId) => set((state) => applyColumnChange(state, applyFocusChatColumn(state, selectedTabId, false)) ?? state),
  toggleChatColumn: (tabId) => set((state) => applyColumnChange(state, applyToggleChatColumn(state, tabId)) ?? state),
  selectConversation: (tabId) => set((state) => {
    if (state.chatColumnIdFilter?.(tabId) === false) return state;
    const [current] = state.chatColumnTabIds;
    const single = state.minimapCollapsed && state.chatColumnTabIds.length === 1 && current
      && !isDashboardSpecialColumn(current) && !state.pinnedChatColumnTabIds.includes(current);
    const next = applyFocusChatColumn(single ? { ...state, chatColumnLimit: 1 } : state, tabId);
    return applyColumnChange(state, next) ?? state;
  }),
  focusChatColumn: (tabId) => {
    if (get().chatColumnIdFilter?.(tabId) === false) return;
    set((state) => applyColumnChange(state, applyFocusChatColumn(state, tabId)) ?? state);
  },
  replaceLauncherColumn: (launcherId, nextId) => set(state => {
    const index = state.chatColumnTabIds.indexOf(launcherId);
    if (index < 0 || state.chatColumnTabIds.includes(nextId) || state.chatColumnIdFilter?.(nextId) === false) return state;
    const replace = (id: string) => id === launcherId ? nextId : id;
    const pinnedChatColumnTabIds = state.pinnedChatColumnTabIds.map(replace);
    if (state.pinnedChatColumnTabIds.includes(launcherId)) persistChatColumnPins(pinnedChatColumnTabIds);
    return {
      chatColumnTabIds: state.chatColumnTabIds.map(replace), pinnedChatColumnTabIds,
      selectedTabId: state.selectedTabId === launcherId ? nextId : state.selectedTabId,
    };
  }),
  setChatColumnLimit: (limit) => set((state) => {
    const chatColumnLimit = clampDashboardChatColumnLimit(limit);
    return applyColumnChange(state, {
      ...columnSnapshot(state.chatColumnTabIds, state.activeChatColumn, chatColumnLimit, state.pinnedChatColumnTabIds),
      chatColumnLimit,
    }) ?? state;
  }),
  openOrReloadPreviewColumn: (info) => set((state) => {
    const normalized = normalizeDashboardPreviewSource(info);
    const alreadyOpen = state.chatColumnTabIds.includes(DASHBOARD_PREVIEW_COLUMN_ID);
    const next = applyFocusChatColumn(state, DASHBOARD_PREVIEW_COLUMN_ID);
    if (!next.chatColumnTabIds.includes(DASHBOARD_PREVIEW_COLUMN_ID)) return next;
    return applyColumnChange(state, {
      ...next,
      previewColumn: {
        ...normalized,
        reloadKey: alreadyOpen || sameArtifactPath(state.previewColumn?.sourcePath, normalized.sourcePath)
          ? (state.previewColumn?.reloadKey ?? 0) + 1
          : 0,
        isDirty: false,
      },
    }) ?? state;
  }),
  setPreviewDirty: (isDirty) => set((state) => {
    if (!state.previewColumn || state.previewColumn.isDirty === isDirty) return state;
    return { previewColumn: { ...state.previewColumn, isDirty } };
  }),
  applyPreviewSaved: (result) => set((state) => {
    if (!state.previewColumn || !sameArtifactPath(state.previewColumn.sourcePath, result.sourcePath)) return state;
    const sourcePath = normalizeDashboardPreviewPath(result.sourcePath);
    const previewPath = normalizeDashboardPreviewPath(result.previewPath);
    return {
      previewColumn: {
        ...state.previewColumn,
        htmlPath: previewPath,
        sourcePath,
        previewPath,
        isDirty: hasDirtyArtifactDrafts([dashboardDraftOwner]),
        reloadKey: state.previewColumn.reloadKey + 1,
        label: dashboardPreviewLabel(sourcePath, state.previewColumn.sourceKind),
      },
    };
  }),
  toggleChatColumnPin: (tabId) => set((state) => {
    if (!tabId || !state.chatColumnTabIds.includes(tabId)) return state;
    const pinned = new Set(state.pinnedChatColumnTabIds);
    if (pinned.has(tabId)) pinned.delete(tabId);
    else pinned.add(tabId);
    const pinnedChatColumnTabIds = state.chatColumnTabIds.filter((id) => pinned.has(id));
    persistChatColumnPins(pinnedChatColumnTabIds);
    return { pinnedChatColumnTabIds };
  }),
  addChatColumn: (tabId) => set((state) => {
    const chatColumnTabIds = normalizeChatColumns(state.chatColumnTabIds);
    const existingIndex = chatColumnTabIds.indexOf(tabId);
    if (existingIndex >= 0) {
      return { selectedTabId: tabId, chatColumnTabIds, activeChatColumn: existingIndex };
    }
    const next = openChatColumnWithEviction(
      chatColumnTabIds,
      tabId,
      state.chatColumnLimit,
      state.pinnedChatColumnTabIds,
      currentActiveTabId(chatColumnTabIds, state.activeChatColumn),
    );
    if (!next) {
      notifyChatColumnOpenBlocked();
      return {
        chatColumnTabIds,
        activeChatColumn: activeChatColumnIndex(chatColumnTabIds, state.activeChatColumn),
      };
    }
    return applyColumnChange(state, withPinnedSync(state.pinnedChatColumnTabIds, {
      selectedTabId: tabId,
      chatColumnTabIds: next,
      activeChatColumn: Math.max(0, next.indexOf(tabId)),
    })) ?? state;
  }),
  moveChatColumn: (from, to) => set((state) => {
    const chatColumnTabIds = normalizeChatColumns(state.chatColumnTabIds);
    if (from < 0 || from >= chatColumnTabIds.length || to < 0 || to > chatColumnTabIds.length || from === to) return state;
    // Slots are measured while the dragged column remains in the array.
    // Removing it first shifts every following slot one position to the left.
    const toIndex = to > from ? to - 1 : to;
    if (toIndex === from) return state;
    const activeTabId = currentActiveTabId(chatColumnTabIds, state.activeChatColumn);
    const [movedTabId] = chatColumnTabIds.splice(from, 1);
    chatColumnTabIds.splice(toIndex, 0, movedTabId!);
    const activeChatColumn = activeTabId ? chatColumnTabIds.indexOf(activeTabId) : 0;
    return {
      selectedTabId: activeTabId,
      chatColumnTabIds,
      activeChatColumn: Math.max(0, activeChatColumn),
    };
  }),
  insertChatColumn: (tabId, index) => set((state) => {
    const chatColumnTabIds = normalizeChatColumns(state.chatColumnTabIds);
    const slot = Math.min(Math.max(index, 0), chatColumnTabIds.length);
    const existingIndex = chatColumnTabIds.indexOf(tabId);
    if (existingIndex >= 0) {
      const toIndex = slot > existingIndex ? slot - 1 : slot;
      if (toIndex === existingIndex) return state;
      const activeTabId = currentActiveTabId(chatColumnTabIds, state.activeChatColumn);
      chatColumnTabIds.splice(existingIndex, 1);
      chatColumnTabIds.splice(toIndex, 0, tabId);
      const activeChatColumn = activeTabId ? chatColumnTabIds.indexOf(activeTabId) : 0;
      return {
        selectedTabId: activeTabId,
        chatColumnTabIds,
        activeChatColumn: Math.max(0, activeChatColumn),
      };
    }
    const next = openChatColumnWithEviction(
      chatColumnTabIds,
      tabId,
      state.chatColumnLimit,
      state.pinnedChatColumnTabIds,
      currentActiveTabId(chatColumnTabIds, state.activeChatColumn),
      slot,
    );
    if (!next) {
      notifyChatColumnOpenBlocked();
      return state;
    }
    return applyColumnChange(state, withPinnedSync(state.pinnedChatColumnTabIds, {
      selectedTabId: tabId,
      chatColumnTabIds: next,
      activeChatColumn: Math.max(0, next.indexOf(tabId)),
    })) ?? state;
  }),
  setActiveChatColumn: (index) => set((state) => {
    const chatColumnTabIds = normalizeChatColumns(state.chatColumnTabIds);
    if (!chatColumnTabIds.length) return { selectedTabId: null, chatColumnTabIds, activeChatColumn: 0 };
    const activeChatColumn = activeChatColumnIndex(chatColumnTabIds, index);
    return {
      selectedTabId: chatColumnTabIds[activeChatColumn],
      chatColumnTabIds,
      activeChatColumn,
    };
  }),
  removeChatColumn: (index) => set((state) => {
    const chatColumnTabIds = normalizeChatColumns(state.chatColumnTabIds);
    if (!chatColumnTabIds.length) return { selectedTabId: null, chatColumnTabIds, activeChatColumn: 0 };
    const removedIndex = activeChatColumnIndex(chatColumnTabIds, index);
    chatColumnTabIds.splice(removedIndex, 1);
    const activeChatColumn = activeChatColumnIndex(
      chatColumnTabIds,
      state.activeChatColumn > removedIndex ? state.activeChatColumn - 1 : state.activeChatColumn,
    );
    return applyColumnChange(state, withPinnedSync(state.pinnedChatColumnTabIds, {
      selectedTabId: chatColumnTabIds[activeChatColumn] ?? null,
      chatColumnTabIds,
      activeChatColumn,
    })) ?? state;
  }),
  setHighlightedEventId: (highlightedEventId) => set((state) => ({
    highlightedEventId,
    highlightedEventRequest: state.highlightedEventRequest + 1,
  })),
  setMinimapWidth: (width, hostWidth = viewportWidth()) => {
    const { minimapWidth: preferred, sessionListCollapsed, minimapCollapsed } = get();
    if (minimapCollapsed) return;
    const minimapWidth = clampDashboardMinimapWidth(width, hostWidth, sessionListCollapsed);
    // A key or drag against the stop must not overwrite a wider saved preference.
    if (minimapWidth === dashboardPanelWidths(hostWidth, preferred, sessionListCollapsed).minimapWidth) return;
    persistMinimapWidth(minimapWidth);
    set({ minimapWidth });
  },
  toggleMinimapCollapsed: () => {
    const minimapCollapsed = !get().minimapCollapsed;
    persistPanelCollapsed(DASHBOARD_MINIMAP_COLLAPSED_STORAGE_KEY, minimapCollapsed);
    set({ minimapCollapsed });
  },
  toggleSessionListCollapsed: () => {
    const sessionListCollapsed = !get().sessionListCollapsed;
    persistPanelCollapsed(DASHBOARD_SESSION_LIST_COLLAPSED_STORAGE_KEY, sessionListCollapsed);
    set({ sessionListCollapsed });
  },
  requestUserTurnStep: (tabId, delta) => set((state) => queueUserTurnRequest(state, tabId, { kind: "step", delta })),
  requestUserTurnByLabel: (tabId, label) => set((state) => queueUserTurnRequest(state, tabId, { kind: "label", label })),
  requestUserTurnLatest: (tabId) => set((state) => queueUserTurnRequest(state, tabId, { kind: "latest" })),
  requestConversationFirst: (tabId) => set((state) => queueUserTurnRequest(state, tabId, { kind: "first" })),
  requestConversationImages: (tabId) => set((state) => queueUserTurnRequest(state, tabId, { kind: "images" })),
  claimUserTurnRequest: (tabId, seq) => {
    const request = get().userTurnRequests[tabId];
    if (!request || request.seq !== seq) return null;
    set((state) => {
      if (state.userTurnRequests[tabId]?.seq !== seq) return state;
      const { [tabId]: _claimed, ...rest } = state.userTurnRequests;
      return { userTurnRequests: rest };
    });
    return request;
  },
  queueTranscriptTurnRequest: (tabId, payload) => {
    if (!tabId || !isValidUserTurnPayload(payload)) return false;
    set((state) => queueUserTurnRequest(state, tabId, payload));
    return true;
  },
  openTranscriptTurnRequest: (tabId, payload) => {
    if (get().chatColumnIdFilter?.(tabId) === false) return false;
    let opened = false;
    set((state) => {
      if (!tabId || !isValidUserTurnPayload(payload)) return state;
      const focused = applyFocusChatColumn(state, tabId, false);
      if (!focused.chatColumnTabIds.includes(tabId)) {
        notifyChatColumnOpenBlocked();
        return state;
      }
      const next = applyColumnChange(state, {
        ...focused,
        open: true,
        ...queueUserTurnRequest(state, tabId, payload),
      });
      if (!next) return state;
      opened = true;
      return next;
    });
    return opened;
  },
}));

function queueUserTurnRequest(
  state: Pick<DashboardViewState, "userTurnRequests" | "userTurnRequestSeq">,
  tabId: string,
  payload: DashboardUserTurnRequestPayload,
): Partial<Pick<DashboardViewState, "userTurnRequests" | "userTurnRequestSeq">> {
  if (!tabId || !isValidUserTurnPayload(payload)) return {};
  const seq = state.userTurnRequestSeq + 1;
  const request: DashboardUserTurnRequest = payload.kind === "label"
    ? { tabId, seq, kind: "label", label: payload.label.trim() }
    : payload.kind === "step"
      ? { tabId, seq, kind: "step", delta: payload.delta }
      : { tabId, seq, kind: payload.kind };
  return {
    userTurnRequestSeq: seq,
    userTurnRequests: {
      ...state.userTurnRequests,
      [tabId]: request,
    },
  };
}

/** A compact window must neither inherit nor overwrite the main window's layout. */
export function beginEphemeralDashboardSession(): () => void {
  const snapshot = useDashboardViewStore.getState();
  dashboardPreferencesPersistent = false;
  useDashboardViewStore.setState({
    open: false, yourTurnTabId: null, pendingDashboardRequest: null, chatColumnIdFilter: null,
    query: "", workspaceFilter: null, agentFilter: null, stateFilter: null,
    selectedTabId: null, chatColumnTabIds: [], activeChatColumn: 0,
    pinnedChatColumnTabIds: [], chatColumnLimit: DASHBOARD_CHAT_COLUMN_LIMIT_DEFAULT,
    minimapWidth: null, minimapCollapsed: true, sessionListCollapsed: narrowTalkWindow(),
    previewColumn: null, userTurnRequests: {}, userTurnRequestSeq: 0,
  });
  return () => {
    // Restore before enabling writes; no temporary pin or width escapes this host.
    useDashboardViewStore.setState({ ...snapshot, open: false, pendingDashboardRequest: null });
    dashboardPreferencesPersistent = true;
  };
}
