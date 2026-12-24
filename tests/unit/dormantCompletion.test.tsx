import { dashboardText } from "../helpers/dashboardA11y";
// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DormancyRecordReceipt, FeedSessionPayload, SessionAttentionKind } from "../../src/lib/ipc";
import { useSessionAttentionStore, isAttentionUnseen, DORMANT_COMPLETIONS_STORAGE_KEY, readDormantCompletions } from "../../src/stores/sessionAttentionStore";
import { useDashboardViewStore } from "../../src/stores/dashboardViewStore";
import { openDormantCompletionRecord } from "../../src/lib/dormantCompletion";
import { AGENT_DORMANT_DESCRIPTION } from "../../src/lib/agentDormancy";
import { ChatColumn } from "../../src/components/dashboard/ChatColumn";
import { DashboardCardRow } from "../../src/components/dashboard/DashboardCardRow";
import { buildDashboardCards, resolveDisplayState } from "../../src/components/dashboard/dashboardModel";
import { mergeWebPaneTurns } from "../../src/lib/webPaneTranscript";
import type { Workspace } from "../../src/types";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { mountDetachedDashboardHost } from "../../src/lib/dashboardHost";
import { useToastStore } from "../../src/stores/toastStore";

const ipc = vi.hoisted(() => ({ getAgentDormancyRecord: vi.fn(), openMainDashboard: vi.fn(async () => false) }));
vi.mock("../../src/lib/ipc", async (original) => ({ ...await original<typeof import("../../src/lib/ipc")>(), ...ipc }));
const receipt: DormancyRecordReceipt = { ptySessionId: "pty", agentKind: "claude",
  agentSessionId: "11111111-1111-4111-8111-111111111111", ptyGeneration: 7, savedAt: 1000, bytes: 256 };
const tab = { id: "tab", sessionId: "pty", agentId: "claude", agentKind: "claude" as const, agentSessionId: receipt.agentSessionId };
function payload(kind: SessionAttentionKind = "done", revision = 1, epoch = 7): FeedSessionPayload {
  return { session_id: "pty", session_revision: revision, status: { lifecycle: "alive", session_epoch: epoch,
    ui_state: kind === "done" ? "done" : kind === "none" ? "idle" : "waiting",
    attention: { kind, attention_id: kind === "none" ? null : `${kind}-id`, detail: null, state_since: 100 } } };
}
function change(value: FeedSessionPayload) {
  useSessionAttentionStore.getState().applyChanged({ ...value, v: 2, kind: "event", event: "status.changed", server_epoch: "server", seq: value.session_revision });
}
function preserve() {
  return useSessionAttentionStore.getState().preserveDormantCompletion("pty", ["tab"], receipt, "done-id");
}
function unseen() {
  const store = useSessionAttentionStore.getState();
  return isAttentionUnseen("tab", store.attentionBySession.pty, store.seenAttentionByTab);
}
beforeEach(() => {
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  useSessionAttentionStore.getState().resetForTests();
  useDashboardViewStore.setState({ open: false, chatColumnTabIds: [], pinnedChatColumnTabIds: [], chatColumnLimit: 4, query: "", stateFilter: null });
  vi.clearAllMocks();
  change(payload());
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("a completion retained through process dormancy", () => {
  it("opens a detached dormant completion locally without selecting or launching", async () => {
    preserve();
    const release = mountDetachedDashboardHost();
    useWorkspaceListStore.setState({ workspaces: [{ id: "ws", panes: [{ id: "p", tabs: [tab] }] }] as Workspace[] });
    const onSelectTab = vi.fn();
    try {
      if (!openDormantCompletionRecord(tab, true)) onSelectTab();
      await Promise.resolve(); await Promise.resolve();
      expect(onSelectTab).not.toHaveBeenCalled();
      expect(ipc.openMainDashboard).not.toHaveBeenCalled();
      expect(useDashboardViewStore.getState()).toMatchObject({ open: true, selectedTabId: "tab", userTurnRequests: { tab: { kind: "latest" } } });
      expect(unseen()).toBe(true);
    } finally { release(); }
  });
  it.each([
    { parentAlive: true, saved: true, expected: "delegated" },
    { parentAlive: false, saved: true, expected: "done" },
    { parentAlive: true, saved: false, expected: "stopped" },
  ] as const)("delegated dormancy: parentAlive=$parentAlive saved=$saved is $expected", ({ parentAlive, saved, expected }) => {
    if (saved) expect(preserve()).toBe(true);
    const child = { ...tab, delegatedByTabId: "parent", delegatedByAgentSessionId: "parent-conversation", delegatedAt: 100 };
    const workspace: Workspace = { id: "ws", name: "Synthetic", gridTemplateId: "1x1", status: "running", createdAt: 1,
      panes: [{ id: "pane", agentId: "claude", sessionId: "pty", tabs: [child], activeTabId: "tab" }] };
    const card = buildDashboardCards([workspace], {
      metadataBySession: {}, volatileMetadataBySession: { pty: { ptyAlive: false } },
      attentionBySession: useSessionAttentionStore.getState().attentionBySession,
      dormantCompletionsBySession: useSessionAttentionStore.getState().dormantCompletionsBySession,
      seenAttentionByTab: new Map(), doneMarkByTab: new Map(), stallsBySession: {},
      lastLogBySession: {}, lastLogAtBySession: {}, hasTerminalBuffer: () => false, now: 1000,
      delegationParents: { parent: { tabId: "parent", label: "Parent", alive: parentAlive,
        state: parentAlive ? "alive" : "ended", checkedAt: 1000, agentSessionId: "parent-conversation" } },
    } as Parameters<typeof buildDashboardCards>[1])[0];
    expect(resolveDisplayState(card)).toBe(expected);
    if (saved) expect(unseen()).toBe(true);
  });
  it("stays unread after exit, an empty snapshot, and local read-state hydration", () => {
    expect(preserve()).toBe(true);
    change({ ...payload("none", 2), status: { ...payload("none", 2).status, lifecycle: "exited" } });
    expect(unseen()).toBe(true);
    useSessionAttentionStore.getState().applySnapshot({ server_epoch: "server", seq: 3, sessions: [] });
    expect(unseen()).toBe(true);
    useSessionAttentionStore.getState().resetForTests();
    useSessionAttentionStore.getState().hydrateSeen();
    expect(unseen()).toBe(true);
    expect(readDormantCompletions().pty.receipt).toEqual(receipt);
  });
  it("keeps explicit read state across hydration without marking the notification again", () => {
    preserve();
    useSessionAttentionStore.getState().markSeen("tab", "done-id");
    useSessionAttentionStore.getState().resetForTests();
    useSessionAttentionStore.getState().hydrateSeen();
    expect(unseen()).toBe(false);
  });
  it.each(["input", "approval", "error", "rate_limited"] as const)("does not overwrite new %s attention with an old completion", (kind) => {
    preserve(); change(payload(kind, 2));
    expect(useSessionAttentionStore.getState().attentionBySession.pty.kind).toBe(kind);
    expect(useSessionAttentionStore.getState().dormantCompletionsBySession.pty).toBeUndefined();
    expect(preserve()).toBe(false);
  });
  it("drops the old record binding when a new process epoch appears", () => {
    preserve(); change(payload("none", 2, 8));
    expect(useSessionAttentionStore.getState().dormantCompletionsBySession.pty).toBeUndefined();
  });
  it("refuses a failed notification save so its caller can keep the process", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    expect(preserve()).toBe(false);
    expect(useSessionAttentionStore.getState().dormantCompletionsBySession.pty).toBeUndefined();
    expect(unseen()).toBe(true);
  });
  it("rejects an empty receipt or a changed completion identity", () => {
    const store = useSessionAttentionStore.getState();
    expect(store.preserveDormantCompletion("pty", ["tab"], { ...receipt, bytes: 0 }, "done-id")).toBe(false);
    expect(store.preserveDormantCompletion("pty", ["tab"], receipt, "previous-id")).toBe(false);
    expect(store.preserveDormantCompletion("pty", ["tab"], { ...receipt, ptyGeneration: 8 }, "done-id")).toBe(false);
    expect(localStorage.getItem(DORMANT_COMPLETIONS_STORAGE_KEY)).toBeNull();
  });
  it("opens the saved conversation through the existing dashboard without reading the notification", () => {
    preserve(); useDashboardViewStore.getState().setQuery("unrelated");
    expect(openDormantCompletionRecord(tab, true)).toBe(true);
    expect(useDashboardViewStore.getState()).toMatchObject({ open: true, query: "", selectedTabId: "tab", chatColumnTabIds: ["tab"] });
    expect(unseen()).toBe(true);
    expect(openDormantCompletionRecord(tab, false)).toBe(false);
  });
  it("a full pinned dashboard handles the click without falling through to process launch", () => {
    preserve(); useDashboardViewStore.setState({ chatColumnLimit: 2, chatColumnTabIds: ["a", "b"], pinnedChatColumnTabIds: ["a", "b"] });
    expect(openDormantCompletionRecord(tab, true)).toBe(true);
    expect(useDashboardViewStore.getState().chatColumnTabIds).toEqual(["a", "b"]);
    expect(unseen()).toBe(true);
  });
});

describe("the dormant conversation display", () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => { container = document.createElement("div"); document.body.append(container); root = createRoot(container); preserve(); });
  afterEach(() => { act(() => root.unmount()); container.remove(); });
  function card() {
    const workspace: Workspace = { id: "ws", name: "Work", gridTemplateId: "1x1", status: "running", createdAt: 1,
      panes: [{ id: "pane", agentId: "claude", sessionId: "pty", tabs: [tab], activeTabId: "tab" }] };
    return buildDashboardCards([workspace], { metadataBySession: {}, volatileMetadataBySession: {},
      attentionBySession: useSessionAttentionStore.getState().attentionBySession, seenAttentionByTab: new Map(),
      stallsBySession: {}, lastLogBySession: {}, lastLogAtBySession: {}, doneMarkByTab: new Map(), hasTerminalBuffer: () => false, now: 1000 })[0];
  }
  it("marks a saved conversation as loading without a sentence and keeps the failure alert", async () => {
    let fail!: (reason: Error) => void;
    ipc.getAgentDormancyRecord.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    await act(async () => { root.render(<ChatColumn card={card()} events={[]} now={1000} active pinned={false} dragging={false}
      dropPreview={false} motion={null} targetEventId={null} targetEventRequest={0} syntheticSource={null}
      onActivate={vi.fn()} onTogglePin={vi.fn()} onClose={vi.fn()} onFocusComposer={vi.fn()} onJump={vi.fn()} onReorderKeyDown={vi.fn()} />); });
    const status = container.querySelector('.cmux-dashboard-chat-column-body > [role="status"]')!;
    expect(status.querySelector("svg")).not.toBeNull();
    expect.soft(status.textContent).toBe("");
    expect.soft(status.querySelector("[title]")).toBeNull();
    await act(async () => fail(new Error("missing")));
    expect(status.isConnected).toBe(false);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("保存した会話を開けませんでした: Error: missing");
  });
  it("reads saved replies and exposes the existing resume callback with the process-ended wording", async () => {
    const events = mergeWebPaneTurns([], [{ role: "user", text: "Please inspect" }, { role: "assistant", text: "Saved reply" }], "tab", 1000);
    ipc.getAgentDormancyRecord.mockResolvedValue({ events, telemetryHealth: "ended" });
    const onJump = vi.fn();
    await act(async () => { root.render(<ChatColumn card={card()} events={[]} now={1000} active pinned={false} dragging={false}
      dropPreview={false} motion={null} targetEventId={null} targetEventRequest={0} syntheticSource={null}
      onActivate={vi.fn()} onTogglePin={vi.fn()} onClose={vi.fn()} onFocusComposer={vi.fn()} onJump={onJump} onReorderKeyDown={vi.fn()} />); });
    expect(ipc.getAgentDormancyRecord).toHaveBeenCalledWith(receipt);
    expect(dashboardText(container)).toContain("Saved reply");
    expect(dashboardText(container)).toContain(AGENT_DORMANT_DESCRIPTION);
    const resume = container.querySelector<HTMLButtonElement>('button[aria-label="会話を再開"]')!;
    act(() => resume.click());
    expect(onJump).toHaveBeenCalledOnce();
    expect(unseen()).toBe(true);
  });
  it("shows the same dormancy explanation in the dashboard list", () => {
    act(() => root.render(<DashboardCardRow card={card()} selected={false} open={false} now={1000} hideWorkspaceBadge={false} onSelect={vi.fn()} onJump={vi.fn()} />));
    expect(container.querySelector(`[data-dashboard-status="dormant"][role="img"]`)?.getAttribute("aria-label")).toBe(AGENT_DORMANT_DESCRIPTION);
  });
});
