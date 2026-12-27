// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  spawn: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...await original<typeof import("@tauri-apps/api/core")>(),
  invoke: mocks.invoke,
}));
vi.mock("../../src/components/layout/socketCommands", () => ({
  handleSocketCommand: mocks.spawn,
}));

import { PausedWorkOrders } from "../../src/components/dashboard/WorkOrderContract";
import { handleWorkOrderSpawnRequest } from "../../src/lib/workOrderBridge";
import { useUiStore } from "../../src/stores/uiStore";
import { useWorkOrderStore } from "../../src/stores/workOrderStore";

let container: HTMLDivElement;
let root: Root;
const paused = { workOrderId: "advance-order", planVersion: 1, goal: "図をまとめる", sealedAt: 2 };
const other = { workOrderId: "other", planVersion: 3, goal: "表をまとめる", sealedAt: 7 };

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  mocks.invoke.mockReset();
  mocks.spawn.mockReset();
  useUiStore.setState({ activePaneId: "restored-tab" });
  useWorkOrderStore.setState({ contractDraftBySession: {}, dismissedSignatureBySession: {} });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("paused plans in the inbox", () => {
  it("restores a sealed plan without the draft or original tab and launches only its next work item", async () => {
    const requestId = "advance-order:1:b:spawn";
    mocks.spawn.mockResolvedValue({ sessionId: "session-b" });
    mocks.invoke.mockImplementation(async (command: string, args: unknown) => {
      if (command === "workorder_preview") return [paused, other];
      if (command === "workorder_go") {
        expect(args).toEqual({ id: "advance-order", resumeVersion: 1 });
        // Simulate the native event for the second item, through the real tab bridge.
        await handleWorkOrderSpawnRequest({
          requestId,
          workOrderId: "advance-order",
          planVersion: 1,
          workItemId: "b",
          cwd: "C:\\sealed-worktree",
          agentKind: "codex",
          launchEnv: { MYCMUX_HANDOFF_PROMPT_FILE: "C:\\handoff.md" },
          label: "図をまとめる",
        });
        return { sealed: "alreadySealed", spawnRequestId: requestId };
      }
      if (command === "workorder_spawn_result") return;
      throw new Error("Unexpected command");
    });

    await act(async () => root.render(<PausedWorkOrders />));
    expect(mocks.invoke.mock.calls).toEqual([["workorder_preview", { id: null, cwd: null }]]);
    expect(container.textContent).toContain(paused.goal);
    expect(container.textContent).toContain(other.goal);
    expect(mocks.spawn).not.toHaveBeenCalled();
    const button = container.querySelector<HTMLButtonElement>("button")!;
    expect(button.textContent).toContain("再開");
    await act(async () => {
      button.click();
      button.click();
    });

    expect(mocks.invoke.mock.calls.filter(([command]) => command === "workorder_go")).toEqual([
      ["workorder_go", { id: paused.workOrderId, resumeVersion: paused.planVersion }],
    ]);
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    expect(mocks.spawn).toHaveBeenCalledWith("pane.spawn_tab", expect.objectContaining({
      anchorSessionId: "restored-tab", cwd: "C:\\sealed-worktree", activate: false,
    }));
    expect(mocks.invoke).toHaveBeenCalledWith("workorder_spawn_result", {
      requestId, result: { sessionId: "session-b" },
    });
    expect(container.querySelectorAll("button")).toHaveLength(1);
    expect(container.textContent).toContain(other.goal);
    expect(useWorkOrderStore.getState().contractDraftBySession).toEqual({});
  });

  it("discards an earlier window refresh if the user resumed before it returned", async () => {
    let resolve!: (plans: typeof paused[]) => void;
    const stale = new Promise<typeof paused[]>((done) => { resolve = done; });
    mocks.invoke.mockResolvedValueOnce([paused]).mockReturnValueOnce(stale)
      .mockResolvedValueOnce({ sealed: "alreadySealed", spawnRequestId: null });
    await act(async () => root.render(<PausedWorkOrders />));
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await act(async () => container.querySelector<HTMLButtonElement>("button")!.click());
    await act(async () => resolve([paused]));
    expect(container.querySelector("button")).toBeNull();
    expect(container.textContent).toContain("自動進行を再開しました");
  });

  it("can reload the saved plans when the first read fails", async () => {
    mocks.invoke.mockRejectedValueOnce(new Error("read failed")).mockResolvedValueOnce([other]);
    await act(async () => root.render(<PausedWorkOrders />));
    const retry = container.querySelector<HTMLButtonElement>("button")!;
    expect(retry.textContent).toContain("読み直す");
    await act(async () => retry.click());
    expect(container.textContent).toContain(other.goal);
    expect(mocks.invoke).toHaveBeenCalledTimes(2);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });
});
