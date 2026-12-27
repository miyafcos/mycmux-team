import { create } from "zustand";

export type AgentTabContent = "terminal" | "conversation";
export const normalizeAgentTabContent = (value: unknown): AgentTabContent => value === "conversation" ? "conversation" : "terminal";
// 0.91.4 wrote "conversation" under the old key while the setting decided whether it applied.
// The setting no longer gates a choice, so only the old "terminal" entries are carried over.
export const LEGACY_AGENT_TAB_VIEW_KEY = "mycmux:agent-tab-views";
export const AGENT_TAB_VIEW_KEY = "mycmux:agent-tab-choices";
export const AGENT_TAB_VIEW_LIMIT = 256;

export function readAgentTabViews(): Record<string, AgentTabContent> {
  try {
    const current = localStorage.getItem(AGENT_TAB_VIEW_KEY);
    const value: unknown = JSON.parse(current ?? localStorage.getItem(LEGACY_AGENT_TAB_VIEW_KEY) ?? "null");
    if (!Array.isArray(value)) return {};
    return Object.fromEntries(value.filter((entry): entry is [string, AgentTabContent] =>
      Array.isArray(entry) && entry.length === 2 && typeof entry[0] === "string" && entry[0].length > 0
      && entry[0].length <= 256 && (entry[1] === "terminal" || current !== null && entry[1] === "conversation"))
      .slice(-AGENT_TAB_VIEW_LIMIT));
  } catch { return {}; }
}

/** A look at the terminal that ends by itself (see useTerminalVisit). */
export interface TerminalVisit {
  /** When the reply that was running began, to tell the next one from it. */
  turn: number | null;
  /** Something has waited for an answer since the visit began. */
  asked: boolean;
  /** How long the unsent terminal line was when the last question appeared. */
  askedLine?: number;
}

interface AgentTabViewState {
  views: Record<string, AgentTabContent>;
  /** Tabs that show their terminal for now, whatever `views` says. Never persisted. */
  visits: Record<string, TerminalVisit>;
  setVisit: (tabId: string, visit: TerminalVisit | null) => void;
  conversationTabs: Record<string, true>;
  /** While the history panel is open it shows the terminal; calling this closes it. Never persisted. */
  historyClosers: Record<string, () => void>;
  setHistoryCloser: (tabId: string, close: (() => void) | null) => void;
  setConversationVisible: (tabId: string, visible: boolean) => void;
  /** Tabs whose readable conversation waits for a message being written. Never persisted. */
  waitingTabs: Record<string, true>;
  setConversationWaiting: (tabId: string, waiting: boolean) => void;
  /** How often a person asked for a tab's conversation while it waited. Never persisted. */
  conversationRequests: Record<string, number>;
  requestConversation: (tabId: string) => void;
  setView: (tabId: string, view: AgentTabContent) => void;
}

/** Only a person's choice is persisted. Temporary record failures never write here. */
export const useAgentTabViewStore = create<AgentTabViewState>((set) => ({
  views: readAgentTabViews(),
  visits: {},
  setVisit: (tabId, visit) => set(state => {
    if (!visit && !state.visits[tabId]) return state;
    const visits = { ...state.visits };
    if (visit) visits[tabId] = visit;
    else delete visits[tabId];
    return { visits };
  }),
  conversationTabs: {},
  historyClosers: {},
  setHistoryCloser: (tabId, close) => set(state => {
    if ((state.historyClosers[tabId] ?? null) === close) return state;
    const historyClosers = { ...state.historyClosers };
    if (close) historyClosers[tabId] = close;
    else delete historyClosers[tabId];
    return { historyClosers };
  }),
  setConversationVisible: (tabId, visible) => set(state => {
    if (Boolean(state.conversationTabs[tabId]) === visible) return state;
    const conversationTabs = { ...state.conversationTabs };
    if (visible) conversationTabs[tabId] = true;
    else delete conversationTabs[tabId];
    return { conversationTabs };
  }),
  waitingTabs: {},
  setConversationWaiting: (tabId, waiting) => set(state => {
    if (Boolean(state.waitingTabs[tabId]) === waiting) return state;
    const waitingTabs = { ...state.waitingTabs };
    if (waiting) waitingTabs[tabId] = true;
    else delete waitingTabs[tabId];
    return { waitingTabs };
  }),
  conversationRequests: {},
  requestConversation: tabId => set(state => ({
    conversationRequests: { ...state.conversationRequests, [tabId]: (state.conversationRequests[tabId] ?? 0) + 1 },
  })),
  setView: (tabId, value) => {
    if (!tabId || tabId.length > 256) return;
    set(state => {
      // Another window may have saved its own tabs since this one last read the list.
      const stored = readAgentTabViews();
      const entries = Object.entries(Object.keys(stored).length > 0 ? stored : state.views).filter(([id]) => id !== tabId);
      entries.push([tabId, normalizeAgentTabContent(value)]);
      const bounded = entries.slice(-AGENT_TAB_VIEW_LIMIT);
      try { localStorage.setItem(AGENT_TAB_VIEW_KEY, JSON.stringify(bounded)); } catch { /* Storage is optional. */ }
      const { [tabId]: _over, ...visits } = state.visits;
      return { views: Object.fromEntries(bounded), visits };
    });
  },
}));

if (typeof window !== "undefined") {
  window.addEventListener("storage", event => {
    if (event.key === AGENT_TAB_VIEW_KEY) useAgentTabViewStore.setState({ views: readAgentTabViews() });
  });
}
