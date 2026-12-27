// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", async (original) => ({ ...await original<object>(), invoke: native.invoke, isTauri: () => false }));

import { applySweep, defaultApplyDependencies, formatSweepFailures, scanTabs, type SweepScanSource } from "../../src/components/layout/tabSweep";
import { useComposerStore } from "../../src/stores/composerStore";
import { resetPaneCloseOperationsForTests } from "../../src/lib/paneCloseOperation";
import { restoreClosedBatch } from "../../src/lib/closedTabRestore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { confirmPtyExit, publishCodexRestoreNoticeEpoch } from "../../src/lib/codexRestoreLifecycle";
import type { Workspace } from "../../src/types";

const tabs = ["keep", "one", "two", "three"].map((id) => (
  { id, sessionId: `s-${id}`, agentId: "shell", type: "terminal" as const, label: `名前 ${id}` }
));
const workspace: Workspace = {
  id: "w", name: "ひかりスタ", createdAt: 1, gridTemplateId: "1x1", status: "running",
  panes: [{ id: "p", sessionId: "s-keep", agentId: "shell", activeTabId: "keep", tabs }],
};
const tabIds = () => useWorkspaceListStore.getState().workspaces[0].panes.flatMap((pane) => pane.tabs.map((tab) => tab.id));

const scan = (id?: string) => scanTabs({
  workspaces: useWorkspaceListStore.getState().workspaces,
  activeWorkspaceId: "w",
  activeSessionId: null,
  metadata: {},
  processMetadata: {},
  processMetadataAvailable: true,
  lastOutputBySession: {},
  isScreenObserved: () => false,
  readTail: async () => [],
  now: 1,
} satisfies SweepScanSource, id === undefined ? undefined : new Set([id]));

beforeEach(() => {
  window.__MYCMUX_AGENT_WIRE_BOOT__ = { runningEnabled: true, generation: "boot" };
  window.__MYCMUX_AGENT_WIRE_DOCUMENT__ = "fixture-proof";
  useWorkspaceListStore.setState({ workspaces: [workspace], activeWorkspaceId: "w" });
  tabs.forEach((tab, index) => {
    publishCodexRestoreNoticeEpoch(tab.sessionId, 950 + index);
    confirmPtyExit(tab.sessionId, 950 + index);
  });
});
afterEach(() => {
  delete window.__MYCMUX_AGENT_WIRE_BOOT__;
  delete window.__MYCMUX_AGENT_WIRE_DOCUMENT__;
  native.invoke.mockReset();
  resetPaneCloseOperationsForTests();
});

/**
 * The backend's side of one close at a time. A plan stays reserved until it is cancelled or
 * finalized, as in `close.rs`: a failed save refuses that step and leaves the ledger as it was.
 */
function trialBackend(fails: (action: string, tabId: string) => boolean = () => false) {
  let plans = 0;
  let reserved: string | null = null;
  const planned = new Map<string, Array<{ id: string }>>();
  const actions: string[] = [];
  const stoppedEpochs = new Map(tabs.map((tab, index) => [tab.id, String(950 + index)]));
  const receipt = (operation: string, phase: string, result: string) => ({
    operation, phase, trialTargets: [], trialTabs: [],
    targets: planned.get(operation)!.map((tab) => ({ tab, epoch: stoppedEpochs.get(tab.id), result, error: null })),
  });
  native.invoke.mockImplementation(async (command: string, args: { request?: Record<string, any> }) => {
    const request = args?.request;
    if (command === "agent_wire_status") return { generation: "boot", revision: "1", tabs: [] };
    if (command !== "agent_wire_close" || !request) return undefined;
    const operation = request.operation as string;
    if (request.action === "prepare") {
      if (reserved) throw new Error("trial_close_busy");
      reserved = `close-${++plans}`;
      planned.set(reserved, request.tabs);
      return receipt(reserved, "confirm", "untouched");
    }
    const tabId = planned.get(operation)![0].id;
    actions.push(`${request.action} ${tabId}`);
    if (fails(request.action, tabId)) throw new Error("trial_close_save_failed");
    if (request.action === "cancel" || request.action === "finalize") reserved = null;
    // The terminal epochs above stand for exited programs, which a stop reports as they are.
    return receipt(operation, request.action === "observe" ? "confirm" : "complete",
      request.action === "confirm" ? "stopped" : "untouched");
  });
  return actions;
}

const close = { scan, command: defaultApplyDependencies.command };
const plan = { closeDeadTabIds: ["one", "two", "three"] };

describe("a sweep with the conversation view (trial) on", () => {
  it("goes on after one failed save, names that tab, and undoes only what it closed", async () => {
    let failures = 0;
    const actions = trialBackend((action, tabId) => action === "confirm" && tabId === "two" && failures++ === 0);

    const result = await applySweep(plan, close);

    expect(failures).toBe(1);
    expect(actions).toContain("cancel two");
    expect(result).toMatchObject({ closed: 2, failed: ["名前 two"] });
    expect(tabIds()).toEqual(["keep", "two"]);

    await restoreClosedBatch(result.batch!);
    expect(tabIds()).toEqual(["keep", "one", "two", "three"]);
  });

  it("keeps each failed save with its tab and gives one instruction for retrying both", async () => {
    trialBackend((action, id) => action === "confirm" && id !== "one");
    const result = await applySweep(plan, close);
    expect(result.closed).toBe(1);
    expect(result.failureDetails).toMatchObject([
      { id: "two", name: "名前 two", reason: expect.stringContaining("保存できませんでした") },
      { id: "three", name: "名前 three", reason: expect.stringContaining("保存できませんでした") },
    ]);
    const message = formatSweepFailures(result);
    expect(message).toContain("名前 two、名前 three");
    expect(message.match(/保存できませんでした/g)).toHaveLength(1);
    expect(message).toContain("「内訳」");
    expect(message).toContain("もう一度閉じてください");
    expect(message).not.toContain("trial_close_save_failed");
    await restoreClosedBatch(result.batch!);
  });

  it("reports failed saves once when another tab takes longer to close", async () => {
    const result = await applySweep(plan, {
      scan, command: async (_cmd, args) => {
        if (args.sessionId === "s-one") throw new Error("trial_close_save_failed");
        if (args.sessionId === "s-two") return { pending: true, settled: Promise.resolve(true) };
        if (args.sessionId === "s-three") throw new Error("trial_close_save_failed");
      },
    });
    const progress = formatSweepFailures(result);
    expect(progress).toContain("終了を待っているタブ: 名前 two");
    expect(progress).not.toContain("名前 one");
    const final = await result.settled!;
    expect(final.closed).toBe(1);
    const message = formatSweepFailures(final);
    expect(message).toContain("名前 one、名前 three");
    expect(message.match(/保存できませんでした/g)).toHaveLength(1);
  });

  it("counts a tab that left the layout as closed when clearing up afterwards fails", async () => {
    const actions = trialBackend((action, tabId) => action === "finalize" && tabId === "one"
      && actions.filter((item) => item === "finalize one").length === 1);

    const result = await applySweep(plan, close);

    expect(actions.filter((item) => item === "finalize one")).toHaveLength(2);
    expect(result).toMatchObject({ closed: 3 });
    expect(result.failed).toBeUndefined();
    expect(tabIds()).toEqual(["keep"]);
    await restoreClosedBatch(result.batch!);
    expect(tabIds()).toEqual(["keep", "one", "two", "three"]);
  });

  it("preserves a draft received after the trial stop request", async () => {
    const actions = trialBackend((action, id) => {
      if (action === "confirm" && id === "one") useComposerStore.getState().setDraft("s-one", "返信");
      return false;
    });
    try {
      const result = await applySweep(plan, close);
      expect(actions).toContain("finalize one");
      expect(result).toMatchObject({ closed: 2, failed: ["名前 one"] });
      expect(tabIds()).toEqual(["keep", "one"]);
      expect(useComposerStore.getState().draftBySession["s-one"]).toBe("返信");
      await restoreClosedBatch(result.batch!);
      expect(tabIds()).toEqual(["keep", "one", "two", "three"]);
    } finally {
      useComposerStore.getState().clearDraft("s-one");
    }
  });

  it("keeps a tab whose reply box was written to while the stop was being prepared", async () => {
    let calls = 0;
    const actions = trialBackend();
    const base = native.invoke.getMockImplementation()!;
    native.invoke.mockImplementation(async (command: string, args: { request?: Record<string, any> }) => {
      if (args?.request?.action === "observe" && ++calls === 1) useComposerStore.getState().setDraft("s-one", "返信");
      return base(command, args);
    });

    const result = await applySweep(plan, close);

    expect(actions).not.toContain("confirm one");
    expect(actions).toContain("cancel one");
    expect(result).toMatchObject({ closed: 2, failed: ["名前 one"] });
    expect(tabIds()).toEqual(["keep", "one"]);
    useComposerStore.getState().clearDraft("s-one");
    await restoreClosedBatch(result.batch!);
    expect(tabIds()).toEqual(["keep", "one", "two", "three"]);
  });
});
