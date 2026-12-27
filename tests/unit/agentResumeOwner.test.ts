import { describe, expect, it, vi } from "vitest";
import { ownerWindowInFragments, ownerLocationInFragments, agentResumeOwnerLocation, agentResumeOwnerWindow, openAgentResumeOwner, openSessionInWindow, connectAgentResumeOwnerNavigation } from "../../src/lib/agentResumeOwner";
import type { WindowFragment } from "../../src/lib/ipc";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { useAgentTabViewStore } from "../../src/stores/agentTabViewStore";
// Loaded on first use, which can outlast the waits below on a busy machine.
import "../../src/stores/dispatchWatchdogStore";

const mocks = vi.hoisted(() => ({ fragments: vi.fn(), emitTo: vi.fn(), focus: vi.fn(), listen: vi.fn().mockResolvedValue(vi.fn()), openTab: vi.fn() }));
vi.mock("../../src/stores/dispatchWatchdogStore", async original => ({ ...await original<typeof import("../../src/stores/dispatchWatchdogStore")>(), openWatchdogSession: mocks.openTab }));
vi.mock("../../src/lib/ipc", async original => ({ ...await original<typeof import("../../src/lib/ipc")>(), getWindowFragments: mocks.fragments, focusWindow: mocks.focus }));
vi.mock("@tauri-apps/api/event", () => ({ emitTo: mocks.emitTo, listen: mocks.listen }));
vi.mock("../../src/lib/windowContext", () => ({ windowLabel: () => "main" }));
const peer = { window_label: "peer", pending: false, workspaces: [{ name: "Research", panes: [{ agent_id: "claude-code", label: "Parent", tabs: [{ session_id: "owner", label: "Design review" }] }] }] } as unknown as WindowFragment;
describe("SI owner navigation", () => {
  it("sends directly to the indexed owner before focusing it and propagates failures", async () => {
    mocks.emitTo.mockClear(); mocks.focus.mockClear();
    await openSessionInWindow("mycmux-w2", "pending-session");
    expect(mocks.emitTo).toHaveBeenCalledWith("mycmux-w2", "mycmux://agent-resume-open-owner", { sessionId: "pending-session" });
    expect(mocks.focus).toHaveBeenCalledWith("mycmux-w2");
    expect(mocks.emitTo.mock.invocationCallOrder[0]).toBeLessThan(mocks.focus.mock.invocationCallOrder[0]);
    mocks.focus.mockRejectedValueOnce(new Error("cannot focus"));
    await expect(openSessionInWindow("mycmux-w2", "pending-session")).rejects.toThrow("cannot focus");
    mocks.emitTo.mockClear(); mocks.focus.mockClear();
  });
  it("opens the terminal there when that is what it is for", async () => {
    mocks.emitTo.mockClear(); mocks.listen.mockClear();
    await openSessionInWindow("mycmux-w2", "asking", true);
    expect(mocks.emitTo).toHaveBeenCalledWith("mycmux-w2", "mycmux://agent-resume-open-owner", { sessionId: "asking", inTerminal: true });

    const stop = connectAgentResumeOwnerNavigation();
    await vi.waitFor(() => expect(mocks.listen).toHaveBeenCalled(), { timeout: 3000 });
    const opened = mocks.listen.mock.calls[0][1] as (event: { payload: unknown }) => void;
    const tab = { id: "asking-tab", sessionId: "asking", agentId: "claude", agentKind: "claude" as const, type: "terminal" as const };
    useWorkspaceListStore.getState()._replaceWorkspaces([{ id: "w", name: "Research", gridTemplateId: "1x1", status: "running", createdAt: 1,
      panes: [{ id: "p", sessionId: "asking", agentId: "claude", activeTabId: tab.id, tabs: [tab] }] }]);
    useAgentTabViewStore.setState({ views: {}, visits: {} });
    opened({ payload: { sessionId: "asking" } });
    opened({ payload: { sessionId: "someone-else", inTerminal: true } });
    await vi.waitFor(() => expect(mocks.openTab).toHaveBeenCalledWith("asking"), { timeout: 3000 });
    expect(useAgentTabViewStore.getState().visits).toEqual({});
    opened({ payload: { sessionId: "asking", inTerminal: true } });
    await vi.waitFor(() => expect(useAgentTabViewStore.getState().visits).toHaveProperty("asking-tab"), { timeout: 3000 });
    expect(mocks.openTab.mock.calls.every(([id]) => id === "asking")).toBe(true);
    useAgentTabViewStore.setState({ views: {}, visits: {} });
    opened({ payload: { sessionId: "asking", inTerminal: true } });
    stop();
    await new Promise(done => setTimeout(done, 20));
    expect(useAgentTabViewStore.getState().visits).toEqual({});
    useWorkspaceListStore.getState()._replaceWorkspaces([]);
  });
  it("distinguishes a hidden PTY from an owner in a peer window", async () => {
    expect(ownerWindowInFragments([peer], "owner")).toBe("peer");
    expect(ownerLocationInFragments([peer], "owner")).toEqual({ windowLabel: "peer", workspaceName: "Research", paneName: "Design review", otherWindow: true });
    expect(ownerWindowInFragments([{ ...peer, pending: true }], "owner")).toBeNull();
    expect(ownerWindowInFragments([peer], "hidden")).toBeNull();
    useWorkspaceListStore.getState()._replaceWorkspaces([]); mocks.fragments.mockResolvedValue([peer]);
    expect(await agentResumeOwnerWindow("owner")).toBe("peer");
    expect(await agentResumeOwnerLocation("owner")).toMatchObject({ workspaceName: "Research", paneName: "Design review", otherWindow: true });
    await openAgentResumeOwner("owner");
    expect(mocks.emitTo).toHaveBeenCalledWith("peer", "mycmux://agent-resume-open-owner", { sessionId: "owner" });
    expect(mocks.focus).toHaveBeenCalledWith("peer");
  });
  it("uses the peer pane display name and preserves explicit user labels like the existing header", () => {
    const fragment = structuredClone(peer);
    const tab = fragment.workspaces[0].panes[0].tabs![0];
    tab.label_source = "ai"; tab.label = "Old generated label"; tab.display_name = "Current readable name";
    expect(ownerLocationInFragments([fragment], "owner")?.paneName).toBe("Current readable name");
    tab.label_source = "user"; tab.label = "My chosen name";
    expect(ownerLocationInFragments([fragment], "owner")?.paneName).toBe("My chosen name");
  });
  it("binds navigation to the current webview and removes its listener", async () => {
    const stop=connectAgentResumeOwnerNavigation();
    await vi.waitFor(() => expect(mocks.listen).toHaveBeenCalled(), { timeout: 3000 });
    expect(mocks.listen.mock.calls.at(-1)?.[2]).toEqual({ target: { kind: "Webview", label: "main" } });
    stop();
  });
});
