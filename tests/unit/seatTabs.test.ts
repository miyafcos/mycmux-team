// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sent = vi.hoisted(() => ({ setSeatTabs: vi.fn(), setSeatDone: vi.fn(), wroteTo: new Set<string>(), changed: () => {} }));
vi.mock("../../src/lib/ipc", () => ({ setSeatTabs: sent.setSeatTabs, setSeatDone: sent.setSeatDone }));
vi.mock("../../src/lib/humanSent", () => ({
  hasHumanSent: (id: string | null | undefined) => !!id && sent.wroteTo.has(id),
  onHumanSentChanged: (callback: () => void) => { sent.changed = callback; return () => {}; },
}));

import { clearSessionDormancy, recordSessionDormancy } from "../../src/lib/agentDormancy";
import { markConversationDone, startSeatTabs, syncSeatTabsForGrok } from "../../src/lib/seatTabs";
import { getAllWindows } from "@tauri-apps/api/window";
import { requestPeerSocketCommand } from "../../src/lib/socketCommandWindows";

vi.mock("@tauri-apps/api/window", async original => ({
  ...await original<typeof import("@tauri-apps/api/window")>(), getAllWindows: vi.fn(),
}));
vi.mock("../../src/lib/socketCommandWindows", () => ({ requestPeerSocketCommand: vi.fn() }));
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import type { PaneTab, Workspace } from "../../src/types";

const tab = (id: string, over: Partial<PaneTab> = {}): PaneTab =>
  ({ id, sessionId: `pty-${id}`, agentId: "claude", type: "terminal", agentKind: "claude", agentSessionId: `talk-${id}`, ...over });
const show = (...tabs: PaneTab[]) => useWorkspaceListStore.setState({ workspaces: [{ id: "w", name: "w", createdAt: 1, status: "running",
  gridTemplateId: "1x1", panes: [{ id: "p", agentId: "claude", sessionId: "p", activeTabId: tabs[0]?.id ?? "", tabs }] } as unknown as Workspace] });
const lastList = () => sent.setSeatTabs.mock.calls.at(-1)?.[0] as { tabId: string }[];
let stop = () => {};

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  sent.setSeatTabs.mockResolvedValue(undefined);
  sent.setSeatDone.mockResolvedValue(undefined);
  sent.wroteTo.clear();
  localStorage.clear();
  usePaneMetadataStore.setState({ metadata: {} });
  useSessionAttentionStore.getState().resetForTests();
});
afterEach(() => { stop(); vi.useRealTimers(); });

describe("the list of tabs the backend gets", () => {
  it("names every tab that can run a CLI, running or not, with who asked for it", async () => {
    show(tab("a"),
      tab("child", { delegatedByTabId: "a", delegatedByAgentSessionId: "talk-old", agentAccountId: "acc" }),
      tab("mine", { delegatedByTabId: "a", delegatedByAgentSessionId: "talk-old", origin: { kind: "human" } }),
      tab("shell", { agentKind: undefined, agentSessionId: undefined }),
      tab("web", { type: "web" }), tab("document", { type: "browser" }), tab("planned", { lifecycle: "declared" }));
    stop = startSeatTabs();
    await vi.advanceTimersByTimeAsync(100);
    expect(lastList()).toEqual([
      { tabId: "a", sessionId: "pty-a", agentKind: "claude", agentSessionId: "talk-a", accountId: null, parentTabId: null, parentAgentSessionId: null, dormant: false, humanWrote: false },
      { tabId: "child", sessionId: "pty-child", agentKind: "claude", agentSessionId: "talk-child", accountId: "acc", parentTabId: "a", parentAgentSessionId: "talk-old", dormant: false, humanWrote: false },
      { tabId: "mine", sessionId: "pty-mine", agentKind: "claude", agentSessionId: "talk-mine", accountId: null, parentTabId: null, parentAgentSessionId: null, dormant: false, humanWrote: false },
      expect.objectContaining({ tabId: "shell", agentKind: null, agentSessionId: null }),
    ]);
  });

  it("names a parent that another window holds, so the backend can count this child", async () => {
    show(tab("child", { delegatedByTabId: "parent-elsewhere" }));
    stop = startSeatTabs();
    await vi.advanceTimersByTimeAsync(100);
    expect(lastList()).toMatchObject([{ tabId: "child", parentTabId: "parent-elsewhere" }]);
  });

  it("is sent again only when it changed: a new tab, another conversation, a text from the user", async () => {
    show(tab("a"));
    stop = startSeatTabs();
    await vi.advanceTimersByTimeAsync(100);
    show(tab("a"));
    usePaneMetadataStore.setState({ metadata: { "pty-a": { agentKind: "claude", agentSessionId: "talk-a", agentStatusAt: 5 } } });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sent.setSeatTabs).toHaveBeenCalledTimes(1);
    usePaneMetadataStore.setState({ metadata: { "pty-a": { agentKind: "claude", agentSessionId: "talk-b" } } });
    await vi.advanceTimersByTimeAsync(100);
    expect(lastList()).toMatchObject([{ agentSessionId: "talk-b" }]);
    sent.wroteTo.add("talk-b");
    sent.changed();
    await vi.advanceTimersByTimeAsync(100);
    expect(lastList()).toMatchObject([{ humanWrote: true }]);
    show(tab("a"), tab("b"));
    await vi.advanceTimersByTimeAsync(100);
    expect(lastList().map(({ tabId }) => tabId)).toEqual(["a", "b"]);
    expect(sent.setSeatTabs).toHaveBeenCalledTimes(4);
  });

  it("publishes a dormant Grok close immediately and waits for local and remote lists before resuming", async () => {
    const grok = tab("g", { agentKind: "grok" });
    recordSessionDormancy(grok.sessionId, grok.agentSessionId!);
    show(grok);
    stop = startSeatTabs();
    await vi.advanceTimersByTimeAsync(100);
    expect(lastList()).toMatchObject([{ agentSessionId: "talk-g", dormant: true }]);

    let received!: () => void, peerDone!: () => void;
    sent.setSeatTabs.mockReturnValueOnce(new Promise<void>(resolve => { received = resolve; }));
    show();
    expect(lastList()).toEqual([]);
    vi.mocked(getAllWindows).mockResolvedValue([{ label: "main" }, { label: "mycmux-w2" }] as Awaited<ReturnType<typeof getAllWindows>>);
    vi.mocked(requestPeerSocketCommand).mockImplementationOnce(() => new Promise(resolve => { peerDone = () => resolve(true); }));
    let ready = false;
    const synced = syncSeatTabsForGrok().then(result => { ready = result; });
    await vi.advanceTimersByTimeAsync(0);
    expect(requestPeerSocketCommand).toHaveBeenCalledTimes(1);
    expect(vi.mocked(requestPeerSocketCommand).mock.calls[0][0]).toBe("mycmux-w2");
    expect(ready).toBe(false);
    peerDone();
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toBe(false);
    received();
    await synced;
    expect(ready).toBe(true);

    show(grok);
    expect(lastList()).toMatchObject([{ agentSessionId: "talk-g" }]);
    vi.mocked(requestPeerSocketCommand).mockRejectedValueOnce(new Error("window unavailable"));
    expect(await syncSeatTabsForGrok()).toBe(false);
    clearSessionDormancy(grok.sessionId);
  });

  it("reports a read conversation as dormant until its terminal starts again", async () => {
    show(tab("a"));
    stop = startSeatTabs();
    await vi.advanceTimersByTimeAsync(100);
    recordSessionDormancy("pty-a", "talk-a");
    await vi.advanceTimersByTimeAsync(100);
    expect(lastList()).toMatchObject([{ dormant: true }]);
    stop();
    stop = startSeatTabs();
    await vi.advanceTimersByTimeAsync(100);
    expect(lastList()).toMatchObject([{ dormant: true }]);
    clearSessionDormancy("pty-a");
    await vi.advanceTimersByTimeAsync(100);
    expect(lastList()).toMatchObject([{ dormant: false }]);
  });

  it("is sent again when the backend did not take it", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    sent.setSeatTabs.mockRejectedValueOnce(new Error("busy"));
    show(tab("a"));
    stop = startSeatTabs();
    await vi.advanceTimersByTimeAsync(1_200);
    expect(sent.setSeatTabs).toHaveBeenCalledTimes(2);
  });
});

describe("marks as done", () => {
  it("brings over what 0.91.4 kept in the window, with the time of each mark", async () => {
    useSessionAttentionStore.getState().markDone("a", 123);
    useSessionAttentionStore.getState().markDone("closed", 124);
    show(tab("a"), tab("b"));
    stop = startSeatTabs();
    await vi.advanceTimersByTimeAsync(100);
    expect(sent.setSeatDone.mock.calls).toEqual([["pty-a", 123, true, "a"]]);
  });

  it("brings over the mark of a tab that is listed later, once", async () => {
    useSessionAttentionStore.getState().markDone("late", 123);
    useWorkspaceListStore.setState({ workspaces: [] });
    stop = startSeatTabs();
    await vi.advanceTimersByTimeAsync(100);
    expect(sent.setSeatTabs).toHaveBeenCalledWith([]);
    show(tab("late"));
    await vi.advanceTimersByTimeAsync(100);
    show(tab("late"), tab("b"));
    await vi.advanceTimersByTimeAsync(100);
    expect(sent.setSeatDone.mock.calls).toEqual([["pty-late", 123, true, "late"]]);
  });

  it("does not hand over a mark after the window closed while its list was pending", async () => {
    let finish!: () => void;
    sent.setSeatTabs.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    useSessionAttentionStore.getState().markDone("a", 123);
    show(tab("a"));
    stop = startSeatTabs();
    await vi.advanceTimersByTimeAsync(100);
    stop();
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.setSeatDone).not.toHaveBeenCalled();
  });

  it("brings a mark over again when the backend did not take it", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    useSessionAttentionStore.getState().markDone("a", 123);
    sent.setSeatDone.mockRejectedValueOnce(new Error("busy"));
    show(tab("a"));
    stop = startSeatTabs();
    await vi.advanceTimersByTimeAsync(1_200);
    expect(sent.setSeatDone).toHaveBeenCalledTimes(2);
  });

  it("are kept in both places, so that going back to 0.91.4 finds them", async () => {
    vi.setSystemTime(5_000);
    markConversationDone(tab("a"), true);
    expect(useSessionAttentionStore.getState().doneMarkByTab.get("a")).toBe(5_000);
    markConversationDone(tab("a"), false);
    expect(useSessionAttentionStore.getState().doneMarkByTab.has("a")).toBe(false);
    expect(sent.setSeatDone.mock.calls).toEqual([["pty-a", 5_000, false, "a"], ["pty-a", null, false, "a"]]);
  });
});
