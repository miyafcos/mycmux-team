import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "../../src/types";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import { useComposerStore } from "../../src/stores/composerStore";
import { getClosedPaneCount, popClosedPane } from "../../src/stores/closedPaneStore";
import { useUiStore } from "../../src/stores/uiStore";
import { presendTab, setPresendTabEnabled } from "../../src/lib/presendReading";
import { sampleSeat } from "../helpers/sampleSeat";
import { fixture } from "./fixtures/paneClose";
import { applySweep, scanTabs } from "../../src/components/layout/tabSweep";
import { handleSocketCommand } from "../../src/components/layout/socketCommands";
import { toConfig } from "../../src/components/layout/SocketListener";
import { confirmPtyExit, publishCodexRestoreNoticeEpoch } from "../../src/lib/codexRestoreLifecycle";

const mocks = vi.hoisted(() => ({ kill: vi.fn(), confirm: vi.fn(), evict: vi.fn(), toast: vi.fn(), dismiss: vi.fn() }));
vi.mock("../../src/lib/ipc", async (original) => ({ ...await original<object>(), killSession: mocks.kill }));
vi.mock("../../src/lib/paneCloseConfirmation", () => ({ confirmPaneClose: mocks.confirm }));
vi.mock("../../src/components/terminal/terminalCache", async (original) => ({ ...await original<object>(), evictTerminalCache: mocks.evict }));
vi.mock("../../src/stores/toastStore", () => ({ useToastStore: { getState: () => ({ pushToast: mocks.toast, dismissToast: mocks.dismiss }) } }));
const { closePaneOperation, resetPaneCloseOperationsForTests, PANE_CLOSE_TIMEOUT_MS } = await import("../../src/lib/paneCloseOperation");
const target = { kind: "tab", workspaceId: "w", paneId: "p0", tabId: "t0-0" } as const;
function deferred() {
  let resolve!: () => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function replace(w: Workspace) { useWorkspaceListStore.setState({ workspaces: [w], activeWorkspaceId: "w" }); }
const bulkOptions = { commitBulkLayout: (workspaces: Workspace[]) => useWorkspaceListStore.getState()._replaceWorkspaces(workspaces) };
function retained() { return useWorkspaceListStore.getState().getWorkspace("w")!.panes.some(p => p.tabs.some(t => t.id === "t0-0")); }

beforeEach(() => {
  vi.clearAllMocks(); mocks.kill.mockResolvedValue(undefined); mocks.confirm.mockResolvedValue(true); mocks.toast.mockReturnValue("toast");
  resetPaneCloseOperationsForTests();
  while (popClosedPane()) { /* empty the undo stack */ }
  replace(fixture(2));
  useUiStore.setState({ activePaneId: "pty-0-0" });
  usePaneMetadataStore.setState({ metadata: { "pty-0-0": { cwd: "C:/fixture", processIsShell: false } }, volatileMetadata: {} });
});
afterEach(() => vi.useRealTimers());

it("saves dormant Codex siblings when the exited foreground tab is cleaned up", async () => {
  const layout = fixture(2, 3);
  const pane = layout.panes[0];
  pane.tabs = pane.tabs.map((tab) => ({ ...tab, agentId: "codex", agentKind: "codex" }));
  layout.panes[1].tabs = layout.panes[1].tabs.slice(0, 1);
  const other = { ...layout, id: "other", panes: [fixture(3).panes[2]] };
  useWorkspaceListStore.setState({ workspaces: [layout, other], activeWorkspaceId: layout.id });
  const survivingPane = layout.panes[1].tabs[0].sessionId;
  publishCodexRestoreNoticeEpoch(pane.tabs[0].sessionId, 901);
  confirmPtyExit(pane.tabs[0].sessionId, 901);

  const scan = (id?: string) => scanTabs({
    workspaces: useWorkspaceListStore.getState().workspaces,
    activeWorkspaceId: useWorkspaceListStore.getState().activeWorkspaceId,
    activeSessionId: useUiStore.getState().activePaneId,
    processMetadata: {
      [survivingPane]: { session_id: survivingPane, cwd: "C:/fixture", agent_active: true, process_status: "working" },
    },
    processMetadataAvailable: true,
    metadata: {},
    lastOutputBySession: {},
    isScreenObserved: () => false,
    readTail: async () => [],
    now: 1,
  }, id === undefined ? undefined : new Set([id]));
  const shown = await scan();
  expect(shown.locked.find(tab => tab.id === target.tabId)?.lockReasons).toContain("active");
  expect(shown.dead).toEqual([]);

  // Leave the exited tab selected in its pane without displaying it or waking its siblings.
  useWorkspaceListStore.getState().setActiveWorkspace(other.id);
  expect(useUiStore.getState().activePaneId).toBe(other.panes[0].sessionId);
  const planned = await scan();
  expect(planned.dead.map(tab => tab.id)).toEqual([target.tabId]);
  const result = await applySweep({ closeDeadTabIds: planned.dead.map(tab => tab.id) },
    { scan, command: handleSocketCommand });
  const written = toConfig(useWorkspaceListStore.getState().getWorkspace(layout.id)!);

  expect(written.panes.map(pane => [pane.pane_id, pane.tabs?.map(tab => tab.tab_id)])).toEqual([
    ["p0", ["t0-1", "t0-2"]],
    ["p1", ["t1-0"]],
  ]);
  expect(result).toMatchObject({ closed: 1, errors: [] });
  expect(mocks.kill.mock.calls).toEqual([["pty-0-0"]]);
});

describe("C1-C3 close transaction", () => {
  it("passes the operation kind and selected preflight tabs to confirmation", async () => {
    mocks.confirm.mockResolvedValue(false);
    expect(await closePaneOperation(target, "ui")).toMatchObject({ status: "cancelled" });
    expect(mocks.confirm.mock.calls[0][1]).toBe("tab");
    expect(mocks.confirm.mock.calls[0][2]).toEqual({ targetKind: "tab" });
    mocks.confirm.mockClear();
    replace(fixture(2, 3));
    expect(await closePaneOperation({ kind: "pane", workspaceId: "w", paneId: "p0" }, "ui")).toMatchObject({ status: "cancelled" });
    expect(mocks.confirm.mock.calls[0][2]).toEqual({ targetKind: "pane" });
    expect(mocks.confirm.mock.calls[0][0][0].tabs).toHaveLength(3);
    mocks.confirm.mockClear();
    expect(await closePaneOperation({ kind: "tabs", tabIds: ["t0-0", "t0-2", "missing"] }, "ui", bulkOptions)).toMatchObject({ status: "cancelled" });
    expect(mocks.confirm.mock.calls[0][1]).toBe("pane");
    expect(mocks.confirm.mock.calls[0][2]).toEqual({ targetKind: "tabs" });
    expect(mocks.confirm.mock.calls[0][0].flatMap((pane: Workspace["panes"][number]) => pane.tabs.map(tab => tab.id))).toEqual(["t0-0", "t0-2"]);
    expect(mocks.kill).not.toHaveBeenCalled();
  });

  it("has zero side effects on last-tab refusal", async () => {
    replace(fixture());
    const before = JSON.stringify(useWorkspaceListStore.getState().workspaces);
    expect(await closePaneOperation(target, "ui")).toMatchObject({ status: "refused" });
    expect(mocks.confirm).not.toHaveBeenCalled(); expect(mocks.kill).not.toHaveBeenCalled(); expect(mocks.evict).not.toHaveBeenCalled();
    expect(getClosedPaneCount()).toBe(0); expect(usePaneMetadataStore.getState().metadata["pty-0-0"]).toBeDefined();
    expect(JSON.stringify(useWorkspaceListStore.getState().workspaces)).toBe(before);
  });

  it("does not send a kill before confirmation or on cancellation", async () => {
    let decide!: (yes: boolean) => void;
    mocks.confirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { decide = resolve; }));
    const closing = closePaneOperation(target, "ui");
    await vi.waitFor(() => expect(mocks.confirm).toHaveBeenCalledOnce(), { timeout: 1000 });
    expect(mocks.kill).not.toHaveBeenCalled(); expect(retained()).toBe(true);
    expect(useComposerStore.getState().closingSessions?.has("pty-0-0")).toBe(false);
    decide(false);
    expect(await closing).toMatchObject({ status: "cancelled" });
    expect(mocks.kill).not.toHaveBeenCalled(); expect(getClosedPaneCount()).toBe(0);
  });

  it("CLI remains explicit and never asks", async () => {
    expect(await closePaneOperation(target, "cli")).toMatchObject({ status: "closed" });
    expect(mocks.confirm).not.toHaveBeenCalled(); expect(mocks.kill).toHaveBeenCalledOnce();
  });

  it("drops pre-send state only after the owning tab closes", async () => {
    const closedSession = "pty-0-0";
    const openSession = "pty-1-0";
    setPresendTabEnabled(closedSession, false);
    setPresendTabEnabled(openSession, false);
    mocks.kill.mockRejectedValueOnce(new Error("denied"));
    expect(await closePaneOperation(target, "cli")).toMatchObject({ status: "failed" });
    expect(presendTab(closedSession)?.enabled).toBe(false);
    expect(await closePaneOperation(target, "cli")).toMatchObject({ status: "closed" });
    expect(presendTab(closedSession)).toBeUndefined();
    expect(presendTab(openSession)?.enabled).toBe(false);
  });

  it("clears only the shared draft of a successfully closed PTY", async () => {
    const composer = useComposerStore.getState();
    const closedSession = "pty-0-0";
    const openSession = "pty-1-0";
    composer.setDraft(closedSession, "draft in the closing tab");
    composer.setDraft(openSession, "draft in the other tab");
    const kill = deferred();
    mocks.kill.mockReturnValueOnce(kill.promise);
    try {
      const closing = closePaneOperation(target, "cli");
      await vi.waitFor(() => expect(mocks.kill).toHaveBeenCalledOnce());
      expect(useComposerStore.getState().draftBySession[closedSession]).toBe("draft in the closing tab");
      kill.reject(new Error("denied"));
      expect(await closing).toMatchObject({ status: "failed" });
      expect(useComposerStore.getState().draftBySession[closedSession]).toBe("draft in the closing tab");

      expect(await closePaneOperation(target, "cli")).toMatchObject({ status: "closed" });
      expect(useComposerStore.getState().draftBySession).not.toHaveProperty(closedSession);
      expect(useComposerStore.getState().draftBySession[openSession]).toBe("draft in the other tab");
    } finally {
      composer.clearDraft(closedSession);
      composer.clearDraft(openSession);
    }
  });

  it("keeps live UI, metadata, cache and history when termination fails, then retries", async () => {
    mocks.kill.mockRejectedValueOnce(new Error("denied"));
    expect(await closePaneOperation(target, "ui")).toMatchObject({ status: "failed" });
    expect(retained()).toBe(true); expect(mocks.evict).not.toHaveBeenCalled(); expect(getClosedPaneCount()).toBe(0);
    expect(usePaneMetadataStore.getState().metadata["pty-0-0"]).toBeDefined();
    expect(mocks.toast.mock.calls[0][2]).toMatchObject({ run: expect.any(Function) });
    expect(await closePaneOperation(target, "ui")).toMatchObject({ status: "closed" });
    expect(retained()).toBe(false); expect(getClosedPaneCount()).toBe(1);
  });

  it("remembers each terminal's CLI before kill invalidates it, excluding a CLI that already exited", async () => {
    const kinds = ["antigravity", "claude", "codex", "grok", null, "codex"];
    const layout = fixture(2, kinds.length);
    const { tabs } = layout.panes[0];
    const metadata = usePaneMetadataStore.getState();
    for (const [i, tab] of tabs.entries()) {
      tab.agentId = "shell-starter";
      tab.launchEnv = { MYCMUX_LAUNCH_TARGET: "shell" };
      metadata.setLiveAgent(tab.sessionId, kinds[i] ?? "codex", true);
      if (!kinds[i]) {
        tab.agentKind = "codex";
        tab.agentSessionId = "just-exited";
        metadata.setLiveAgent(tab.sessionId, null, true);
      }
    }
    Object.assign(tabs[1], { agentKind: "codex", agentSessionId: "previous-cli" });
    Object.assign(tabs[5], { agentKind: "codex", agentSessionId: "keep" });
    replace(layout);
    mocks.kill.mockImplementation(async (id: string) => {
      expect(getClosedPaneCount()).toBe(0);
      metadata.setLiveAgent(id, null, false);
    });
    expect(await closePaneOperation(target, "ui")).toMatchObject({ status: "closed" });
    expect(popClosedPane()?.restartEnv).toEqual({ MYCMUX_LAUNCH_TARGET: "agy" });
    expect(await closePaneOperation({ kind: "pane", workspaceId: "w", paneId: "p0" }, "ui")).toMatchObject({ status: "closed" });
    const entries = new Map(tabs.slice(1).map(() => {
      const entry = popClosedPane()!;
      expect(entry).not.toHaveProperty("beforeStop");
      return [entry.paneSessionId, entry] as const;
    }));
    expect(tabs.slice(1, 5).map(tab => entries.get(tab.sessionId)?.restartEnv?.MYCMUX_LAUNCH_TARGET))
      .toEqual(["claude", "codex", "grok", "shell"]);
    expect(entries.get(tabs[5].sessionId)).toMatchObject({ agentKind: "codex", agentSessionId: "keep" });
  });

  it.each([
    ["claude", "cut"], ["codex", "cut"], ["grok", "cut"], ["claude", "waiting"],
  ] as const)("keeps a %s conversation marked %s after its CLI returns to the shell", async (kind, state) => {
    const layout = fixture(2, 2);
    const tab = layout.panes[0].tabs[0];
    const { sessionId } = tab;
    tab.launchEnv = { MYCMUX_LAUNCH_TARGET: "shell" };
    tab.agentKind = kind;
    tab.agentSessionId = "interrupted";
    replace(layout);
    const metadata = usePaneMetadataStore.getState();
    metadata.setLiveAgent(sessionId, kind, true);
    metadata.setLiveAgent(sessionId, null, true);
    metadata.setMetadata(sessionId, { processIsShell: true, agentStatus: state === "waiting" ? "waiting" : "idle" });
    if (state === "cut") useSessionAttentionStore.setState({ seatBySession: { [sessionId]: sampleSeat("cut") } });
    mocks.kill.mockImplementationOnce(async () => {
      metadata.setLiveAgent(sessionId, null, false);
      metadata.setMetadata(sessionId, { agentStatus: "idle" });
      useSessionAttentionStore.setState({ seatBySession: {} });
    });
    try {
      expect(await closePaneOperation(target, "ui")).toMatchObject({ status: "closed" });
      const entry = popClosedPane();
      expect(entry).toMatchObject({ agentKind: kind, agentSessionId: "interrupted" });
      expect(entry?.restartEnv).toBeUndefined();
    } finally {
      useSessionAttentionStore.getState().resetForTests();
    }
  });

  it("waits for a delayed kill and coalesces duplicate closes and history", async () => {
    const kill = deferred(); mocks.kill.mockReturnValueOnce(kill.promise);
    const first = closePaneOperation(target, "ui"); const duplicate = closePaneOperation(target, "ui");
    await vi.waitFor(() => expect(mocks.kill).toHaveBeenCalledOnce(), { timeout: 1000 });
    expect(retained()).toBe(true); expect(getClosedPaneCount()).toBe(0); expect(mocks.evict).not.toHaveBeenCalled();
    kill.resolve(); await Promise.all([first, duplicate]);
    expect(retained()).toBe(false); expect(getClosedPaneCount()).toBe(1); expect(mocks.evict).toHaveBeenCalledOnce();
    expect(await closePaneOperation(target, "ui")).toMatchObject({ status: "refused" }); expect(mocks.kill).toHaveBeenCalledOnce();
  });

  it("timeout retains the view and a retry never duplicates a late kill", async () => {
    vi.useFakeTimers(); const kill = deferred(); mocks.kill.mockReturnValueOnce(kill.promise);
    const first = closePaneOperation(target, "ui");
    await vi.advanceTimersByTimeAsync(PANE_CLOSE_TIMEOUT_MS + 1);
    expect(await first).toMatchObject({ status: "pending" }); expect(retained()).toBe(true); expect(getClosedPaneCount()).toBe(0);
    expect(useComposerStore.getState().closingSessions?.has("pty-0-0")).toBe(true);
    const again = closePaneOperation(target, "ui");
    await vi.advanceTimersByTimeAsync(PANE_CLOSE_TIMEOUT_MS + 1);
    expect(await again).toMatchObject({ status: "pending" }); expect(mocks.kill).toHaveBeenCalledOnce();
    kill.resolve(); await vi.advanceTimersByTimeAsync(0);
    expect(useComposerStore.getState().closingSessions.has("pty-0-0")).toBe(false);
    expect(retained()).toBe(false); expect(getClosedPaneCount()).toBe(1); expect(mocks.kill).toHaveBeenCalledOnce();
  });

  it("rechecks a changed target after each confirmation", async () => {
    mocks.confirm.mockImplementationOnce(async () => {
      const w = fixture(2); w.panes[0].tabs[0].sessionId = "replacement"; replace(w); return true;
    }).mockResolvedValueOnce(false);
    expect(await closePaneOperation(target, "ui")).toMatchObject({ status: "cancelled" });
    expect(mocks.confirm).toHaveBeenCalledTimes(2); expect(mocks.kill).not.toHaveBeenCalled();
  });

  it("C3 R0 keeps the default close asking again when a live tab is renamed during the dialog, as v0.90.17 did", async () => {
    // Comparing without names is for the trial close only (third review C, DESIGN-C3 section 12).
    mocks.confirm.mockImplementationOnce(async () => {
      const w = fixture(2); w.panes[0].tabs[0] = { ...w.panes[0].tabs[0], label: "renamed-during-dialog" }; replace(w); return true;
    }).mockResolvedValueOnce(false);
    expect(await closePaneOperation(target, "ui")).toMatchObject({ status: "cancelled" });
    expect(mocks.confirm).toHaveBeenCalledTimes(2); expect(mocks.kill).not.toHaveBeenCalled();
  });

  it("rechecks the last-pane guard after a confirmation", async () => {
    mocks.confirm.mockImplementationOnce(async () => { replace(fixture()); return true; });
    expect(await closePaneOperation(target, "ui")).toMatchObject({ status: "refused" });
    expect(mocks.kill).not.toHaveBeenCalled(); expect(getClosedPaneCount()).toBe(0);
  });

  it("declared and launcher tabs close without a kill", async () => {
    for (const type of ["launcher", "terminal"] as const) {
      const w = fixture(2, 1, type); w.panes[0].tabs[0].lifecycle = "declared"; replace(w);
      expect(await closePaneOperation(target, "cli")).toMatchObject({ status: "closed" });
    }
    expect(mocks.kill).not.toHaveBeenCalled();
  });

  it("a whole-pane failure retains every tab and does not re-kill successful sessions on retry", async () => {
    replace(fixture(2, 2)); mocks.kill.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("denied"));
    const paneTarget = { kind: "pane", workspaceId: "w", paneId: "p0" } as const;
    expect(await closePaneOperation(paneTarget, "ui")).toMatchObject({ status: "failed" });
    expect(retained()).toBe(true); expect(getClosedPaneCount()).toBe(0);
    expect(await closePaneOperation(paneTarget, "ui")).toMatchObject({ status: "closed" });
    expect(mocks.kill.mock.calls.map(call => call[0])).toEqual(["pty-0-0", "pty-0-1", "pty-0-1"]);
  });

  it.each(["new", "revised", "same edit"] as const)(
    "0912-008 protects a %s draft after a delayed whole-place stop", async change => {
      const drafts = await import("../../src/stores/artifactDraftStore");
      const dialogs = await import("../../src/lib/appConfirmation");
      const answer = vi.spyOn(dialogs, "confirm").mockResolvedValue(true);
      const layout = fixture(2, 2);
      const document = layout.panes[0].tabs[0];
      document.type = "browser";
      document.isDirty = change !== "new";
      replace(layout);
      const key = drafts.artifactDraftKey(document.id, "D:/note.md");
      const first = {
        owner: document.id, sourcePath: "D:/note.md", sourceMtimeMs: 1, revision: 1,
        dirty: true, content: "shown at confirmation", editId: Symbol(),
      };
      const kill = deferred();
      mocks.kill.mockReturnValueOnce(kill.promise);
      try {
        if (change !== "new") drafts.putArtifactDraft(key, first);
        const closing = closePaneOperation({ kind: "pane", workspaceId: "w", paneId: "p0" }, "ui");
        await vi.waitFor(() => expect(mocks.kill).toHaveBeenCalledExactlyOnceWith("pty-0-1"));
        expect(answer).toHaveBeenCalledTimes(change === "new" ? 0 : 1);
        const late = {
          ...first, editId: change === "same edit" ? first.editId : Symbol(),
          content: change === "same edit" ? "deferred snapshot" : "typed during stop",
        };
        drafts.putArtifactDraft(key, late);
        kill.resolve();
        const result = await closing;
        if (change === "same edit") {
          expect(result.closedTabIds).toEqual(["t0-0", "t0-1"]);
          expect(retained()).toBe(false);
          expect(drafts.getArtifactDraft(key)).toBeUndefined();
        } else {
          expect(result.closedTabIds).toEqual(["t0-1"]);
          const pane = useWorkspaceListStore.getState().getWorkspace("w")!.panes[0];
          expect(pane.tabs.map(tab => tab.id)).toEqual(["t0-0"]);
          expect(pane.activeTabId).toBe("t0-0");
          expect(drafts.getArtifactDraft(key)).toBe(late);
          expect(useUiStore.getState().activePaneId).toBe("pty-0-0");
          expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining("資料"), "warning");
          expect(await closePaneOperation(target, "ui")).toMatchObject({ status: "closed" });
          expect(answer).toHaveBeenCalledTimes(change === "new" ? 1 : 2);
          expect(drafts.getArtifactDraft(key)).toBeUndefined();
        }
      } finally {
        kill.resolve();
        drafts.discardArtifactDraft(key);
        answer.mockRestore();
      }
    },
  );

  it("0912-008 does not authorize edits made while the discard question itself was open", async () => {
    const drafts = await import("../../src/stores/artifactDraftStore");
    const dialogs = await import("../../src/lib/appConfirmation");
    const layout = fixture(2, 2);
    layout.panes[0].tabs[0].type = "browser";
    replace(layout);
    const first = {
      owner: "t0-0", sourcePath: "note.md", sourceMtimeMs: 1, revision: 1,
      dirty: true, content: "before", editId: Symbol(),
    };
    const late = { ...first, content: "after", revision: 2, editId: Symbol() };
    drafts.putArtifactDraft("note", first);
    const answer = vi.spyOn(dialogs, "confirm").mockImplementationOnce(async () => {
      drafts.putArtifactDraft("note", late);
      return true;
    });
    try {
      const result = await closePaneOperation({ kind: "pane", workspaceId: "w", paneId: "p0" }, "ui");
      expect(result.status).toBe("cancelled");
      expect(mocks.kill).not.toHaveBeenCalled();
      expect(retained()).toBe(true);
      expect(drafts.getArtifactDraft("note")).toBe(late);
    } finally {
      answer.mockRestore();
      drafts.discardArtifactDraft("note");
    }
  });

  it("keeps a newly-added tab during a delayed whole-pane close", async () => {
    const kill = deferred(); mocks.kill.mockReturnValueOnce(kill.promise);
    const closing = closePaneOperation({ kind: "pane", workspaceId: "w", paneId: "p0" }, "ui");
    await vi.waitFor(() => expect(mocks.kill).toHaveBeenCalledOnce(), { timeout: 1000 });
    const w = fixture(2, 1); w.panes[0].tabs.push({ id: "new", sessionId: "new-session", type: "launcher", agentId: "shell" }); replace(w);
    kill.resolve(); await closing;
    expect(useWorkspaceListStore.getState().getWorkspace("w")!.panes[0].tabs.map(t => t.id)).toEqual(["new"]);
  });

  it("concurrent closes cannot terminate the last remaining tab", async () => {
    replace(fixture(1, 2)); const kill = deferred(); mocks.kill.mockReturnValueOnce(kill.promise);
    const first = closePaneOperation(target, "cli");
    const second = await closePaneOperation({ ...target, tabId: "t0-1" }, "cli");
    expect(second.status).toBe("refused"); kill.resolve(); await first; expect(mocks.kill).toHaveBeenCalledOnce();
  });

  it("bulk failure retains the layout and every undo entry until all kills succeed", async () => {
    mocks.kill.mockRejectedValueOnce(new Error("denied"));
    const bulk = { kind: "tabs", tabIds: ["t0-0", "missing"] } as const;
    expect(await closePaneOperation(bulk, "cli", bulkOptions)).toMatchObject({ status: "failed" });
    expect(retained()).toBe(true); expect(getClosedPaneCount()).toBe(0);
    expect(await closePaneOperation(bulk, "cli", bulkOptions)).toMatchObject({ status: "closed", summary: { skipped: ["missing"], closed: ["t0-0"] } });
    expect(getClosedPaneCount()).toBe(1);
  });

  it("rejects a bulk caller without layout commit capability before any side effect", async () => {
    expect(await closePaneOperation({ kind: "tabs", tabIds: ["t0-0"] }, "cli")).toMatchObject({ status: "failed" });
    expect(retained()).toBe(true); expect(mocks.kill).not.toHaveBeenCalled(); expect(getClosedPaneCount()).toBe(0);
  });

  it("keeps unknown bulk ids as skipped without a kill", async () => {
    expect(await closePaneOperation({ kind: "tabs", tabIds: ["missing"] }, "cli", bulkOptions)).toMatchObject({ status: "closed", summary: { closed: [], skipped: ["missing"] } });
    expect(mocks.kill).not.toHaveBeenCalled(); expect(getClosedPaneCount()).toBe(0);
  });

  it("starts the kill deadline after confirmation rather than timing out a user", async () => {
    vi.useFakeTimers(); let decide!: (yes: boolean) => void;
    mocks.confirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { decide = resolve; }));
    const closing = closePaneOperation(target, "ui");
    await vi.advanceTimersByTimeAsync(PANE_CLOSE_TIMEOUT_MS * 2);
    expect(mocks.kill).not.toHaveBeenCalled(); expect(mocks.toast).not.toHaveBeenCalled();
    decide(false); expect(await closing).toMatchObject({ status: "cancelled" });
  });

  it("late rejection stays visible and can retry without a duplicate undo", async () => {
    vi.useFakeTimers(); const kill = deferred(); mocks.kill.mockReturnValueOnce(kill.promise);
    const closing = closePaneOperation(target, "ui");
    await vi.advanceTimersByTimeAsync(PANE_CLOSE_TIMEOUT_MS + 1);
    expect(await closing).toMatchObject({ status: "pending" });
    kill.reject(new Error("late rejection")); await vi.advanceTimersByTimeAsync(0);
    expect(retained()).toBe(true); expect(getClosedPaneCount()).toBe(0);
    expect(await closePaneOperation(target, "ui")).toMatchObject({ status: "closed" });
    expect(mocks.kill).toHaveBeenCalledTimes(2); expect(getClosedPaneCount()).toBe(1);
  });

  it("a whole-pane late success leaves the logical focus on a remaining session", async () => {
    vi.useFakeTimers(); const kill = deferred(); mocks.kill.mockReturnValueOnce(kill.promise);
    const closing = closePaneOperation({ kind: "pane", workspaceId: "w", paneId: "p0" }, "ui");
    await vi.advanceTimersByTimeAsync(PANE_CLOSE_TIMEOUT_MS + 1);
    expect(await closing).toMatchObject({ status: "pending" }); expect(useUiStore.getState().activePaneId).toBe("pty-0-0");
    kill.resolve(); await vi.advanceTimersByTimeAsync(0);
    expect(useUiStore.getState().activePaneId).toBe("pty-1-0"); expect(getClosedPaneCount()).toBe(1);
  });
});

describe("unsent reply-box input across the close question", () => {
  const draft = () => useComposerStore.setState({ draftBySession: { "pty-0-0": "half written" } });
  beforeEach(() => useComposerStore.setState({ draftBySession: {}, pendingBySession: {}, paneSendsBySession: {},
    dashboardImagesBySession: {}, mentionTokensBySession: {} }));

  it("keeps the draft when the person answers no", async () => {
    draft();
    mocks.confirm.mockResolvedValue(false);
    expect(await closePaneOperation(target, "ui")).toMatchObject({ status: "cancelled" });
    expect(useComposerStore.getState().draftBySession["pty-0-0"]).toBe("half written");
  });

  it("asks again for a draft written while the question was open", async () => {
    mocks.confirm.mockImplementationOnce(async () => { draft(); return true; }).mockResolvedValueOnce(false);
    expect(await closePaneOperation(target, "ui", { draftsAccepted: true })).toMatchObject({ status: "cancelled" });
    expect(mocks.confirm).toHaveBeenCalledTimes(2);
    expect(mocks.confirm.mock.calls[1][2].draftsAccepted).toBe(false);
    expect(mocks.kill).not.toHaveBeenCalled();
  });

  it("asks once when the draft was already there, or was sent while asking", async () => {
    draft();
    mocks.confirm.mockImplementationOnce(async () => { useComposerStore.setState({ draftBySession: {} }); return true; });
    expect(await closePaneOperation(target, "ui")).toMatchObject({ status: "closed" });
    expect(mocks.confirm).toHaveBeenCalledOnce();
  });
});
