// @vitest-environment jsdom
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ destroy: vi.fn(async () => {}), isMain: vi.fn(() => false) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "child", destroy: mocks.destroy }) }));
vi.mock("../../src/lib/windowContext", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../src/lib/windowContext")>(),
  isMainWindow: mocks.isMain, windowLabel: () => "child",
}));
vi.mock("../../src/components/terminal/XTermWrapper", () => ({
  hasTerminalBuffer: () => false, getTerminalWriteCounter: () => 0, getTerminalBufferLines: () => [],
}));
import * as ipc from "../../src/lib/ipc";
import { transferWindowWorkspacesAndClose, __resetWindowCloseStateForTests } from "../../src/components/layout/SocketListener";
import { useComposerStore } from "../../src/stores/composerStore";
import { DASHBOARD_INBOX_COLUMN_ID } from "../../src/stores/dashboardViewStore";
import { __resetToastStoreForTests, useToastStore } from "../../src/stores/toastStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import type { DetachedWorkspace } from "../../src/lib/detachedPane";

beforeEach(() => {
  __resetWindowCloseStateForTests();
  vi.spyOn(ipc, "setWindowCloseIntent").mockImplementation(async (_closing, destroy) => { if (destroy) await mocks.destroy(); });
  mocks.isMain.mockReturnValue(false);
  const tab = { id: "tab", sessionId: "pty-original", agentId: "shell", type: "terminal" as const };
  const workspace: DetachedWorkspace = { id: "transfer", name: "Transfer", gridTemplateId: "1x1", status: "running", createdAt: 1,
    detached: true, detached_from: { workspace_id: "source", pane_id: "source-pane", tab_id: "tab", index: 1 },
    panes: [{ id: "pane", agentId: "shell", sessionId: tab.sessionId, activeTabId: tab.id, tabs: [tab] }] };
  useWorkspaceListStore.getState()._replaceWorkspaces([workspace]);
});
afterEach(() => {
  vi.restoreAllMocks(); vi.clearAllMocks(); useWorkspaceListStore.getState()._replaceWorkspaces([]);
  useComposerStore.setState(useComposerStore.getInitialState());
  __resetToastStoreForTests();
});

describe("drag-only handoff", () => {
  it("publishes browser metadata on the final return handoff", async () => {
    const ws = useWorkspaceListStore.getState().workspaces[0];
    ws.panes[0].tabs[0] = { ...ws.panes[0].tabs[0], type: "browser", htmlPath: "C:/preview.html", sourceKind: "pdf" };
    const publish = vi.spyOn(ipc, "publishWindowFragment").mockResolvedValue();
    vi.spyOn(ipc, "releaseWorkspaces").mockResolvedValue(1);
    await transferWindowWorkspacesAndClose("mycmux-w2");
    expect(publish.mock.calls[0][0].workspaces[0].panes[0].tabs![0]).toMatchObject({
      type: "browser", html_path: "C:/preview.html", source_kind: "pdf",
    });
  });

  it("publishes the origin and PTY, then releases to the receiving peer, then destroys the child", async () => {
    const events: string[] = [];
    const publish = vi.spyOn(ipc, "publishWindowFragment").mockImplementation(async () => { events.push("publish"); });
    const release = vi.spyOn(ipc, "releaseWorkspaces").mockImplementation(async () => { events.push("release"); return 1; });
    mocks.destroy.mockImplementation(async () => { events.push("destroy"); });
    await transferWindowWorkspacesAndClose("mycmux-w2");
    expect(events).toEqual(["publish", "release", "destroy"]);
    expect(publish.mock.calls[0][0].workspaces[0]).toMatchObject({ detached_from: { workspace_id: "source", pane_id: "source-pane", tab_id: "tab", index: 1 } });
    expect(publish.mock.calls[0][0].workspaces[0].panes[0].tabs![0].session_id).toBe("pty-original");
    expect(release).toHaveBeenCalledWith("child", ["transfer"], "mycmux-w2");
  });

  it.each(["publish", "release"])("keeps the child alive when %s fails", async (failed) => {
    const publish = vi.spyOn(ipc, "publishWindowFragment").mockResolvedValue();
    const release = vi.spyOn(ipc, "releaseWorkspaces").mockResolvedValue(1);
    if (failed === "publish") publish.mockRejectedValue(new Error("handoff failed"));
    else release.mockRejectedValue(new Error("handoff failed"));
    await expect(transferWindowWorkspacesAndClose("mycmux-w2")).rejects.toThrow("handoff failed");
    expect(mocks.destroy).not.toHaveBeenCalled();
    if (failed === "publish") expect(release).not.toHaveBeenCalled();
    expect(useWorkspaceListStore.getState().workspaces).toHaveLength(1);
  });

  it.each(["before", "during"])("keeps the detached window when drafts appear %s publication", async when => {
    const inbox = DASHBOARD_INBOX_COLUMN_ID;
    const composer = useComposerStore.getState();
    const image = new File(["image"], "unsent.png", { type: "image/png" });
    const edit = () => {
      composer.setDraft(inbox, "unsent text");
      composer.setDashboardImages("pty-original", [image]);
    };
    if (when === "before") edit();
    const publish = vi.spyOn(ipc, "publishWindowFragment").mockResolvedValue()
      .mockImplementationOnce(async () => { if (when === "during") edit(); });
    const release = vi.spyOn(ipc, "releaseWorkspaces").mockResolvedValue(1);
    await transferWindowWorkspacesAndClose("mycmux-w2");
    expect(publish).toHaveBeenCalledTimes(when === "before" ? 0 : 1);
    expect(release).not.toHaveBeenCalled();
    expect(mocks.destroy).not.toHaveBeenCalled();
    expect(useWorkspaceListStore.getState().workspaces).toHaveLength(1);
    expect(useComposerStore.getState().draftBySession[inbox]).toBe("unsent text");
    expect(useComposerStore.getState().dashboardImagesBySession["pty-original"][0]).toBe(image);
    const notice = useToastStore.getState().transferReservationNotice;
    expect(notice?.message).toContain("画像");
    expect(notice?.message).toContain("受信箱");
    expect(notice?.message).not.toContain("unsent");
    expect(document.body.hasAttribute("inert")).toBe(false);
    composer.clearDraft(inbox);
    composer.setDashboardImages("pty-original", []);
    await transferWindowWorkspacesAndClose("mycmux-w2");
    expect(release).toHaveBeenCalledOnce();
    expect(mocks.destroy).toHaveBeenCalledOnce();
  });

  it("cannot destroy its own receiving window", async () => {
    const publish = vi.spyOn(ipc, "publishWindowFragment").mockResolvedValue();
    await transferWindowWorkspacesAndClose("child");
    expect(publish).not.toHaveBeenCalled();
    expect(mocks.destroy).not.toHaveBeenCalled();
  });
});
