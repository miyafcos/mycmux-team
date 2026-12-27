// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { GroupingRuntimeState, GroupingUndoRecord } from "../../src/stores/groupingRuntimeStore";
import type { Sha256 } from "../../src/lib/persistentLayoutProjection";

const mocks = vi.hoisted(() => ({
  runtime: {} as GroupingRuntimeState,
  invoke: vi.fn(),
  relaunch: vi.fn(),
  pushToast: vi.fn(),
  writeText: vi.fn(),
  trialBoot: vi.fn(() => false),
}));

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: vi.fn(() => new Promise<string>(() => {})),
}));
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  invoke: mocks.invoke,
}));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: mocks.relaunch }));
vi.mock("../../src/lib/agentWireProduct", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/agentWireProduct")>()),
  agentWireTrialBoot: () => mocks.trialBoot(),
}));
vi.mock("../../src/stores/toastStore", () => ({
  useToastStore: { getState: () => ({ pushToast: mocks.pushToast }) },
}));
vi.mock("../../src/stores/groupingRuntimeStore", () => ({
  useGroupingRuntimeStore: () => mocks.runtime,
}));
vi.mock("../../src/stores/workspaceListStore", () => ({
  useWorkspaceListStore: () => ({ workspaces: [], layoutRevision: 0 }),
}));

import { GroupingStatusBar } from "../../src/components/dashboard/GroupingStatusBar";
import { tabGroupingStrings } from "../../src/components/dashboard/dashboardStrings";
import { acquireGroupingPanelOpen } from "../../src/components/layout/groupingPanelPresence";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const signature = "c".repeat(64) as Sha256;
const durabilityBase = {
  requestId: "persist-1",
  layoutRevision: 1,
  signature,
  snapshotDigest: signature,
  leaderGeneration: 1,
};
const undo: GroupingUndoRecord = {
  recordId: "status-undo-1",
  schemaVersion: 1,
  snapshot: { schemaVersion: 1, workspaces: [], selection: { activeWorkspaceId: null, activeSessionId: null, lastActivePaneByWorkspace: {} } },
  report: { movedTabCount: 3, affectedWorkspaceIds: [], emptyWorkspaceIds: [], appliedAt: 1 },
  appliedLayoutSignature: signature,
  expectedStructuralSignature: signature,
  committedLayoutRevision: 1,
  createdAt: 1,
  status: "available",
  expireReason: null,
};

let container: HTMLDivElement;
let root: Root;
let releasePanel: (() => void) | null;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  mocks.invoke.mockReset().mockResolvedValue({ attempt: 7, dirty: false });
  mocks.relaunch.mockReset().mockResolvedValue(undefined);
  mocks.pushToast.mockReset();
  mocks.writeText.mockReset();
  mocks.trialBoot.mockReset();
  mocks.trialBoot.mockReturnValue(false);
  mocks.runtime = {
    boundaryToken: {},
    schemaVersion: 1,
    persistentSchema: { loadedSchemaVersion: 1, migrationComplete: true, schemaEpoch: 1 },
    transitionDepth: 0,
    transitionEpoch: 0,
    transitionSource: null,
    transitionFrames: [],
    operation: null,
    poisoned: false,
    diagnostic: null,
    undo: structuredClone(undo),
    focusIntent: null,
    durability: { status: "saved", ...durabilityBase },
  };
  releasePanel = null;
});

afterEach(() => {
  act(() => releasePanel?.());
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("GroupingStatusBar post-apply visibility", () => {
  it.each(["idle", "pending", "saved"] as const)("renders nothing after apply with %s durability", (status) => {
    mocks.runtime.durability = status === "idle" ? { status } : { status, ...durabilityBase };
    const record = mocks.runtime.undo;
    act(() => root.render(<GroupingStatusBar />));

    expect(container.childElementCount).toBe(0);
    expect(container.textContent).toBe("");
    expect(mocks.runtime.undo).toBe(record);
  });

  it("renders nothing after undo expires or its record is cleared", () => {
    mocks.runtime.undo = { ...undo, status: "expired", expireReason: tabGroupingStrings.undoExpired };
    act(() => root.render(<GroupingStatusBar />));
    expect(container.childElementCount).toBe(0);

    mocks.runtime.undo = null;
    act(() => root.render(<GroupingStatusBar />));
    expect(container.childElementCount).toBe(0);
  });

  it("stays hidden while the panel opens and closes without changing the undo record", () => {
    const record = mocks.runtime.undo;
    act(() => root.render(<GroupingStatusBar />));
    act(() => { releasePanel = acquireGroupingPanelOpen(); });
    act(() => root.render(<GroupingStatusBar />));
    expect(container.childElementCount).toBe(0);

    act(() => releasePanel?.());
    releasePanel = null;
    act(() => root.render(<GroupingStatusBar />));
    expect(container.childElementCount).toBe(0);
    expect(mocks.runtime.undo).toBe(record);
  });

  it.each(["failed", "deferred"] as const)("keeps %s persistence warnings visible with available undo and an open panel", (status) => {
    mocks.runtime.durability = status === "failed"
      ? { status, ...durabilityBase, errorCode: "persistence_failed", retryScheduled: true, failureGeneration: 1 }
      : { status, ...durabilityBase, reason: "not_leader" };
    const record = mocks.runtime.undo;
    act(() => {
      releasePanel = acquireGroupingPanelOpen();
      root.render(<GroupingStatusBar />);
    });

    const bar = container.querySelector(".cmux-grouping-status-bar");
    expect(bar?.getAttribute("data-kind")).toBe("durability_warning");
    expect(bar?.getAttribute("role")).toBe("status");
    expect(bar?.textContent).toBe(tabGroupingStrings.statusDurabilityWarning);
    expect(bar?.querySelector("button")).toBeNull();
    expect(mocks.runtime.undo).toBe(record);

    act(() => releasePanel?.());
    releasePanel = null;
    act(() => root.render(<GroupingStatusBar />));
    expect(container.querySelector(".cmux-grouping-status-bar")?.textContent)
      .toBe(tabGroupingStrings.statusDurabilityWarning);

    mocks.runtime.durability = { status: "saved", ...durabilityBase };
    act(() => root.render(<GroupingStatusBar />));
    expect(container.childElementCount).toBe(0);
    expect(mocks.runtime.undo).toBe(record);
  });

  it("keeps the permanent poison alert, persistence warning, and diagnostic actions operational", async () => {
    mocks.runtime.poisoned = true;
    mocks.runtime.diagnostic = {
      code: "rollback_failed",
      occurredAt: 1,
      layoutRevision: 1,
      operation: "undo",
      errors: ["private details"],
    };
    mocks.runtime.durability = {
      status: "failed",
      ...durabilityBase,
      errorCode: "persistence_failed",
      retryScheduled: false,
      failureGeneration: 1,
    };
    vi.stubGlobal("navigator", { clipboard: { writeText: mocks.writeText } });
    act(() => {
      releasePanel = acquireGroupingPanelOpen();
      root.render(<GroupingStatusBar />);
    });

    const bar = container.querySelector(".cmux-grouping-status-bar");
    expect(bar?.getAttribute("data-kind")).toBe("poisoned");
    expect(bar?.getAttribute("role")).toBe("alert");
    expect(bar?.textContent).toContain(tabGroupingStrings.statusPoisoned);
    expect(bar?.textContent).toContain(tabGroupingStrings.statusDurabilityWarning);
    const buttons = [...container.querySelectorAll("button")];
    expect(buttons.map((button) => button.textContent)).toEqual([
      tabGroupingStrings.statusCopyDiagnostics,
      tabGroupingStrings.statusInspectLayout,
      tabGroupingStrings.statusRestartApp,
    ]);
    expect(buttons.every((button) => !button.disabled && button.tabIndex === 0)).toBe(true);

    act(() => buttons[0].click());
    expect(mocks.writeText).toHaveBeenCalledTimes(1);
    expect(JSON.parse(mocks.writeText.mock.calls[0][0])).toMatchObject({ errors: ["rollback_failed:1"] });

    const minimap = document.createElement("div");
    minimap.className = "cmux-minimap-panel";
    const focusTarget = document.createElement("button");
    minimap.appendChild(focusTarget);
    container.appendChild(minimap);
    minimap.scrollIntoView = vi.fn();
    act(() => buttons[1].click());
    expect(minimap.scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
    expect(document.activeElement).toBe(focusTarget);

    await act(async () => buttons[2].click());
    expect(mocks.invoke).toHaveBeenCalledWith("update_restart_pending", {
      request: { kind: "prepareRecoveryRestart" },
    });
    expect(mocks.relaunch).toHaveBeenCalledTimes(1);
    expect(mocks.invoke).toHaveBeenLastCalledWith("update_restart_pending", {
      request: { kind: "releaseRestart", attempt: 7 },
    });
    expect(container.querySelector(".cmux-grouping-status-bar")?.getAttribute("role")).toBe("alert");
  });

  it("reports recovery preparation and relaunch failures and releases the restart hold", async () => {
    mocks.runtime.poisoned = true;
    mocks.runtime.diagnostic = { code: "rollback_failed", occurredAt: 1, layoutRevision: 1, operation: "undo", errors: [] };
    mocks.invoke.mockRejectedValueOnce("update_drafts_unconfirmed");
    mocks.relaunch.mockRejectedValueOnce(new Error("relaunch failed"));
    act(() => root.render(<GroupingStatusBar />));
    const restart = [...container.querySelectorAll("button")]
      .find((button) => button.textContent === tabGroupingStrings.statusRestartApp)!;

    await act(async () => restart.click());
    expect(mocks.relaunch).not.toHaveBeenCalled();
    expect(mocks.pushToast).toHaveBeenCalledWith(tabGroupingStrings.statusRestartUnconfirmed, "error");

    await act(async () => restart.click());
    expect(mocks.relaunch).toHaveBeenCalledOnce();
    expect(mocks.invoke).toHaveBeenLastCalledWith("update_restart_pending", {
      request: { kind: "releaseRestart", attempt: 7 },
    });
    expect(mocks.pushToast).toHaveBeenCalledTimes(2);
    expect(mocks.pushToast).toHaveBeenLastCalledWith(tabGroupingStrings.statusRestartFailed, "error");
  });

  it("stays open after declining a restart without a saved layout and permits a retry", async () => {
    mocks.runtime.poisoned = true;
    mocks.runtime.diagnostic = { code: "rollback_failed", occurredAt: 1, layoutRevision: 1, operation: "undo", errors: [] };
    mocks.invoke.mockRejectedValueOnce("update_save_cancelled");
    act(() => {
      releasePanel = acquireGroupingPanelOpen();
      root.render(<GroupingStatusBar />);
    });
    const restart = [...container.querySelectorAll("button")]
      .find((button) => button.textContent === tabGroupingStrings.statusRestartApp)!;
    await act(async () => restart.click());
    expect(mocks.relaunch).not.toHaveBeenCalled();
    expect(mocks.pushToast).not.toHaveBeenCalled();
    await act(async () => restart.click());
    expect(mocks.relaunch).toHaveBeenCalledOnce();
  });

  it("C3g names the agent whose child held the restart", async () => {
    // DESIGN-C3 §3.2: the restart is held by any agent's child, and the words name that agent.
    mocks.trialBoot.mockReturnValue(true);
    mocks.relaunch.mockRejectedValueOnce("trial_conversation_stop_unconfirmed_claude");
    mocks.runtime.poisoned = true;
    mocks.runtime.diagnostic = { code: "rollback_failed", occurredAt: 1, layoutRevision: 1, operation: "undo", errors: [] };
    act(() => {
      releasePanel = acquireGroupingPanelOpen();
      root.render(<GroupingStatusBar />);
    });
    const restart = [...container.querySelectorAll("button")]
      .find((button) => button.textContent === tabGroupingStrings.statusRestartApp)!;
    await act(async () => {
      restart.click();
      await Promise.resolve();
    });
    expect(mocks.relaunch).toHaveBeenCalledTimes(1);
    expect(mocks.pushToast).not.toHaveBeenCalled();
    expect(container.querySelector(".cmux-grouping-status-warning")?.textContent)
      .toBe("Claude の会話が止まったことを確認できないため、先に進めません。少し待ってから、もう一度お試しください。直らない時は、PC を再起動してください。");
  });
});
