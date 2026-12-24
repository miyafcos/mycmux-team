// Shared fixtures of the C3a step 6 tests (Gemini and Grok on the screen). Names are made up; nothing real is started.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vitest";
import { TrialConversation } from "../../src/components/terminal/TrialConversation";
import type { AgentWireBoot, AgentWireTabProjection, TrialAgent } from "../../src/lib/agentWireProduct";
import type { WireConversationStatus, WireNotice, WireTranscriptEntry } from "../../src/lib/agentWireTypes";
import { retainTrialWindow, useTrialConversationStore } from "../../src/stores/trialConversationStore";

// The test file mocks both modules (`vi.mock`), so these are its mocks.
export const native = { invoke: vi.mocked(invoke), listen: vi.mocked(listen) };

export const place = { workspaceId: "sample-workspace", paneId: "sample-place" };
const prefs = { model: null, effort: null, mode: null };

// The store keeps the notices it heard (and tab watchers) across tests, so each test gets a subscription of its own.
let round = 0;

export function ref(tabId: string) {
  return { tabId, threadId: "sample-session", generation: "child", subscriptionId: `current-subscription-${round}` };
}

export function projectionOf(agent: TrialAgent | undefined, tabId = "sample-tab", allocation = "sample-allocation"): AgentWireTabProjection {
  return { tabId, allocation, place, ...(agent ? { agent } : {}), activity: "ready", hasHistory: true };
}

export type FakeStatus = WireConversationStatus & { draft: string; hasHistory: boolean; verifiedVersion: boolean };

/** A live conversation's status as Rust reads it for Gemini and Grok (C3a step 5). */
export function acpStatus(tabId: string, over: Partial<FakeStatus> = {}): FakeStatus {
  return {
    conversation: ref(tabId), cwd: "/fixture", sequence: "10", activity: "ready", activeTurnId: null, lastTurn: null,
    pending: [], snapshotText: [], snapshotNotices: [], snapshotOmitted: false, replay: null,
    configuration: { requested: prefs, effective: prefs, source: null, requestState: null, observedTurnId: null },
    tokenUsage: null, verifiedVersion: true, versionUnverified: null, steer: false, models: [], slashCommands: [],
    noResponse: false, replaying: false, draft: "", hasHistory: true, ...over,
  };
}

export function notice(tabId: string, sequence: number, body: Record<string, unknown>, turnId: string | null = null): WireNotice {
  const at = ref(tabId);
  return { generation: at.generation, threadId: at.threadId, subscriptionId: at.subscriptionId, sequence: String(sequence), turnId,
    ...body } as WireNotice;
}

export function bootOf(over: Partial<AgentWireBoot> = {}): AgentWireBoot {
  return { runningEnabled: true, generation: "boot", agents: { gemini: true, grok: true, claude: false },
    available: ["codex", "gemini", "grok"], ...over };
}

export const user = (text: string): WireTranscriptEntry => ({ kind: "user", text });
export const agentSaid = (text: string, cut = false): WireTranscriptEntry => ({ kind: "agent", text, ...(cut ? { cut } : {}) });

export interface Mounted {
  element: HTMLElement;
  callbacks: ((event: { payload: WireNotice }) => void)[];
  send: (payload: WireNotice) => Promise<void>;
  unmount: () => Promise<void>;
  calls: () => [string, { request: Record<string, unknown> } & Record<string, unknown>][];
}

/**
 * Mounts one conversation of the window: the placement lists `tab`, and the status read answers with `status(tab)`. A tab whose
 * answer has no `conversation` is a stopped one.
 */
export async function mountConversation(
  tab: AgentWireTabProjection,
  status: (tab: string) => unknown,
  options: { boot?: AgentWireBoot; placement?: "pane" | "dashboard"; extra?: (request: Record<string, unknown>) => unknown } = {},
): Promise<Mounted> {
  window.__MYCMUX_AGENT_WIRE_BOOT__ = options.boot ?? bootOf();
  window.__MYCMUX_AGENT_WIRE_DOCUMENT__ = "fixture-proof";
  const callbacks: ((event: { payload: WireNotice }) => void)[] = [];
  native.listen.mockImplementation((async (_name: string, fn: (event: { payload: WireNotice }) => void) => { callbacks.push(fn); return () => {}; }) as never);
  native.invoke.mockImplementation((async (name: string, args: { request: Record<string, unknown> }) => {
    const request = args?.request ?? {};
    if (name === "agent_wire_status") {
      if (request.action === "placement") return { generation: "boot", revision: "1", tabs: [tab] };
      if (request.action === "closedTab") return null;
      if (request.action === "conversation") return status(String(request.tab));
      if (request.action === "draft") return undefined;
    }
    return options.extra?.({ ...request, name });
  }) as never);
  const element = document.createElement("div");
  document.body.appendChild(element);
  const root = createRoot(element);
  let stop = () => {};
  await act(async () => { stop = retainTrialWindow(); });
  await act(async () => root.render(<TrialConversation tab={tab} placement={options.placement ?? "pane"} />));
  const handle: Mounted = {
    element, callbacks,
    send: async payload => { await act(async () => callbacks[0]!({ payload })); },
    calls: () => native.invoke.mock.calls as never,
    unmount: async () => {
      const at = open.indexOf(handle);
      if (at < 0) return;
      open.splice(at, 1);
      stop();
      await act(async () => root.unmount());
      element.remove();
    },
  };
  open.push(handle);
  return handle;
}

/** What a test left mounted (a failed test never reaches its own unmount) is let go of, so one failure stays one failure. */
const open: Mounted[] = [];

export async function cleanup() {
  for (const handle of [...open]) await handle.unmount().catch(() => {});
  resetStore();
}

export function resetStore() {
  round += 1;
  delete window.__MYCMUX_AGENT_WIRE_BOOT__;
  delete window.__MYCMUX_AGENT_WIRE_DOCUMENT__;
  useTrialConversationStore.setState({ tabs: [], entries: {}, selection: {}, ready: false, closed: null, error: undefined, placementError: undefined });
  vi.resetAllMocks();
}

/** Every text the person can read and every aria-label under `element`. */
export function readable(element: Element): string {
  const labels = Array.from(element.querySelectorAll("[aria-label]")).map(node => node.getAttribute("aria-label"));
  const placeholders = Array.from(element.querySelectorAll("[placeholder]")).map(node => node.getAttribute("placeholder"));
  return [element.textContent, ...labels, ...placeholders].join("\n");
}
