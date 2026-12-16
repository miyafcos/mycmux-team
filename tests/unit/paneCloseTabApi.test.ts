import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleSocketCommand } from "../../src/components/layout/socketCommands";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useUiStore } from "../../src/stores/uiStore";
import { resetPaneCloseOperationsForTests } from "../../src/lib/paneCloseOperation";
import { paneKindCapabilities } from "../../src/lib/paneKindCapabilities";
import type { PaneTab, Workspace } from "../../src/types";
const mocks = vi.hoisted(() => ({ kill: vi.fn(), write: vi.fn(), evict: vi.fn() }));
vi.mock("../../src/lib/ipc", async original => ({ ...await original<object>(), killSession: mocks.kill,
  writeToSession: mocks.write, writeToSessionGuarded: mocks.write, getWindowFragments: async () => [] }));
vi.mock("../../src/components/terminal/terminalCache", async original => ({ ...await original<object>(), evictTerminalCache: mocks.evict }));
function workspace(type?: PaneTab["type"], isDirty = false): Workspace {
  const tabs: PaneTab[] = [{ id: "target", sessionId: "pty-target", agentId: "shell", type, isDirty },
    { id: "keeper", sessionId: "pty-keeper", agentId: "shell", type: "terminal" }];
  return { id: "w", name: "Test", gridTemplateId: "1x1", createdAt: 0, status: "running",
    panes: [{ id: "p", sessionId: "pty-target", agentId: "shell", activeTabId: "target", tabs }] };
}
function replace(type?: PaneTab["type"], dirty = false) { useWorkspaceListStore.setState({ workspaces: [workspace(type, dirty)], activeWorkspaceId: "w" }); }
const retained = () => useWorkspaceListStore.getState().workspaces[0].panes[0].tabs.some(t => t.id === "target");
beforeEach(() => {
  vi.clearAllMocks(); mocks.kill.mockResolvedValue(undefined); resetPaneCloseOperationsForTests();
  replace("terminal"); usePaneMetadataStore.setState({ metadata: { "pty-target": { cwd: "/fixture" } }, volatileMetadata: {} });
  useUiStore.setState({ activePaneId: null });
});
describe("pane.close_tab kind capabilities and effects", () => {
  it.each([undefined, "terminal", "web", "browser", "launcher", "online"] as const)("closes %s and reports its actual effect", async type => {
    replace(type);
    expect(await handleSocketCommand("pane.close_tab", { sessionId: "pty-target" })).toEqual({
      workspaceId: "w", paneId: "p", tabId: "target", kind: type ?? "terminal", ...paneKindCapabilities({ type }),
      closed: true, effect: type === undefined || type === "terminal" ? "killed" : "hidden", reason: null,
    });
    expect(retained()).toBe(false);
    if (type === undefined || type === "terminal") expect(mocks.kill).toHaveBeenCalledExactlyOnceWith("pty-target");
    else expect(mocks.kill).not.toHaveBeenCalled();
  });
  it("preserves display-only close for a malformed saved null type", async () => {
    const tab = useWorkspaceListStore.getState().workspaces[0].panes[0].tabs[0];
    tab.type = null as unknown as PaneTab["type"];
    expect(await handleSocketCommand("pane.close_tab", { sessionId: "pty-target" })).toMatchObject({
      kind: "terminal", hasPty: true, closeEffect: "hide", closed: true, effect: "hidden",
    });
    expect(retained()).toBe(false); expect(mocks.kill).not.toHaveBeenCalled();
  });
  it("retains unsaved document edits and returns needs_confirmation without any termination", async () => {
    replace("browser", true);
    expect(await handleSocketCommand("pane.close_tab", { session_id: "pty-target" })).toMatchObject({
      kind: "browser", hasPty: true, persistent: false, transferable: true, closeEffect: "confirm_unsaved", sendable: false,
      closed: false, effect: "needs_confirmation", reason: "unsaved",
    });
    expect(retained()).toBe(true); expect(mocks.kill).not.toHaveBeenCalled(); expect(mocks.evict).not.toHaveBeenCalled();
    expect(usePaneMetadataStore.getState().metadata["pty-target"]).toBeDefined();
  });
  it("force explicitly closes an unsaved document without killing a process", async () => {
    replace("browser", true);
    expect(await handleSocketCommand("pane.close_tab", { sessionId: "pty-target", force: true })).toMatchObject({ kind: "browser", closed: true, effect: "hidden", reason: null });
    expect(retained()).toBe(false); expect(mocks.kill).not.toHaveBeenCalled();
  });
  it("force=false keeps the unsaved document", async () => {
    replace("browser", true);
    expect(await handleSocketCommand("pane.close_tab", { sessionId: "pty-target", force: false })).toMatchObject({ effect: "needs_confirmation", closed: false });
    expect(retained()).toBe(true);
  });
  it("declared terminals report hidden because no process was started", async () => {
    useWorkspaceListStore.getState().workspaces[0].panes[0].tabs[0].lifecycle = "declared";
    expect(await handleSocketCommand("pane.close_tab", { sessionId: "pty-target" })).toMatchObject({ kind: "terminal", closed: true, effect: "hidden" });
    expect(mocks.kill).not.toHaveBeenCalled();
  });
  it("waits for terminal termination and keeps the display until success", async () => {
    let done!: () => void;
    mocks.kill.mockReturnValueOnce(new Promise<void>(resolve => { done = resolve; }));
    const pending = handleSocketCommand("pane.close_tab", { sessionId: "pty-target" });
    await vi.waitFor(() => expect(mocks.kill).toHaveBeenCalledOnce());
    expect(retained()).toBe(true); expect(mocks.evict).not.toHaveBeenCalled(); done();
    expect(await pending).toMatchObject({ closed: true, effect: "killed" }); expect(retained()).toBe(false);
  });
  it("kill failure keeps the display and remains an error even with force", async () => {
    mocks.kill.mockRejectedValueOnce(new Error("denied"));
    await expect(handleSocketCommand("pane.close_tab", { sessionId: "pty-target", force: true })).rejects.toThrow("pane close termination failed");
    expect(retained()).toBe(true); expect(mocks.evict).not.toHaveBeenCalled();
  });
  it("force does not bypass the last-tab guard", async () => {
    useWorkspaceListStore.getState().workspaces[0].panes[0].tabs.pop();
    await expect(handleSocketCommand("pane.close_tab", { sessionId: "pty-target", force: true })).rejects.toThrow("refusing to close the last tab of the last pane");
    expect(mocks.kill).not.toHaveBeenCalled(); expect(retained()).toBe(true);
  });
  it("missing sessions retain the existing error", async () => {
    await expect(handleSocketCommand("pane.close_tab", { sessionId: "missing" })).rejects.toThrow("pane.close_tab session not found");
    expect(mocks.kill).not.toHaveBeenCalled();
  });
  it("rejects non-boolean force before closing", async () => {
    await expect(handleSocketCommand("pane.close_tab", { sessionId: "pty-target", force: "true" })).rejects.toThrow("force must be a boolean");
    expect(retained()).toBe(true); expect(mocks.kill).not.toHaveBeenCalled();
  });
  it.each(["web", "browser", "launcher", "online"] as const)("does not broaden terminal send to %s", async type => {
    replace(type);
    await expect(handleSocketCommand("pane.send_text", { sessionId: "pty-target", text: "hello" })).rejects.toThrow("requires a terminal tab");
    expect(mocks.write).not.toHaveBeenCalled(); expect(retained()).toBe(true);
  });
});

describe("editor R2 control API", () => {
  it.each([
    ["pane.close_tab", { sessionId: "pty-target", force: true }],
    ["pane.close_tab", { sessionId: "pty-target", force: false }],
    ["pane.close_tabs", { tabIds: ["target"], force: true }],
    ["pane.close_tabs", { tabIds: ["target", "keeper"], force: true }],
    ["workspace.close", { workspaceId: "w" }],
  ] as const)("refuses a draft without tab.isDirty or a dialog for %s %j", async (cmd, args) => {
    const drafts = await import("../../src/stores/artifactDraftStore");
    const dialogs = await import("../../src/lib/appConfirmation");
    const answer = vi.spyOn(dialogs, "confirm").mockResolvedValue(false);
    replace("browser");
    useWorkspaceListStore.setState({ activeWorkspaceId: null });
    const draft = { owner: "target", sourcePath: "/docs/a.md", sourceMtimeMs: 1, revision: 1, content: "keep", dirty: true };
    drafts.putArtifactDraft("draft", draft);
    try {
      await expect(handleSocketCommand(cmd, args)).rejects.toThrow(/unsaved_artifact_draft.*保存していない資料の変更があるため、閉じませんでした/);
      expect(answer).not.toHaveBeenCalled();
      expect(retained()).toBe(true);
      expect(drafts.getArtifactDraft("draft")).toBe(draft);
      expect(mocks.kill).not.toHaveBeenCalled();
    } finally { drafts.discardArtifactDrafts(["target"]); answer.mockRestore(); }
  });

  it.each([false, true])("0912-008 skips a new draft while pane.close_tabs waits for a terminal (force=%s)", async force => {
    const drafts = await import("../../src/stores/artifactDraftStore");
    const dialogs = await import("../../src/lib/appConfirmation");
    const answer = vi.spyOn(dialogs, "confirm").mockResolvedValue(false);
    const layout = workspace("browser");
    layout.panes[0].tabs.push({ id: "stop", sessionId: "pty-stop", type: "terminal", agentId: "shell" });
    useWorkspaceListStore.setState({ workspaces: [layout] });
    let finish!: () => void;
    mocks.kill.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    const draft = {
      owner: "target", sourcePath: "note.md", sourceMtimeMs: null, content: "typed during egress",
      dirty: true, revision: 1, editId: Symbol(),
    };
    try {
      const closing = handleSocketCommand("pane.close_tabs", { tabIds: ["target", "stop"], force });
      await vi.waitFor(() => expect(mocks.kill).toHaveBeenCalledExactlyOnceWith("pty-stop"));
      drafts.putArtifactDraft("late", draft);
      finish();
      expect(await closing).toMatchObject({ closed: ["stop"], skipped: ["target"] });
      expect(answer).not.toHaveBeenCalled();
      expect(drafts.getArtifactDraft("late")).toBe(draft);
      expect(useWorkspaceListStore.getState().workspaces[0].panes[0].tabs.map(tab => tab.id)).toEqual(["target", "keeper"]);
      expect(mocks.evict).toHaveBeenCalledExactlyOnceWith("pty-stop");
    } finally {
      finish();
      drafts.discardArtifactDraft("late");
      answer.mockRestore();
    }
  });

  it("honors force for the whole pane when there is no actual draft", async () => {
    const { closePaneOperation } = await import("../../src/lib/paneCloseOperation");
    const ws = workspace("browser", true);
    const keep = ws.panes[0].tabs.pop()!;
    ws.panes.push({ ...ws.panes[0], id: "next", tabs: [keep], activeTabId: keep.id, sessionId: keep.sessionId });
    useWorkspaceListStore.setState({ workspaces: [ws] });
    const result = await closePaneOperation({ kind: "pane", workspaceId: "w", paneId: "p" }, "cli", { force: true });
    expect(result.status).toBe("closed");
    expect(retained()).toBe(false);
  });
});
