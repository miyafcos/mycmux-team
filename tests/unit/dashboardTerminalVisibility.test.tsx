// @vitest-environment jsdom
import { ipc } from "./fixtures/accountManagementAppShell";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import * as online from "../../src/lib/ipc";
import OnlinePanel from "../../src/components/online/OnlinePanel";
import { useOnlineSavepointStore } from "../../src/stores/onlineSavepointStore";
import AppShell from "../../src/components/layout/AppShell";
import { useDashboardViewStore } from "../../src/stores/dashboardViewStore";
import { useUiStore } from "../../src/stores/uiStore";

vi.mock("../../src/components/workspace/WorkspaceView", () => ({ default: () =>
  <div data-test-workspace><OnlinePanel workspaceId="fixture" paneId="panel" /></div> }));

it("announces only committed dashboard visibility transitions in the main shell", async () => {
  ipc.current = ipc.child = "main";
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const load = vi.spyOn(online, "cleanupOnlineSavepoints").mockResolvedValue({
    online_dir: "", machine: "", deleted_count: 0, expired_count: 0, stale_count: 0, kept_count: 0,
  });
  vi.spyOn(online, "listTrashedOnlineSavepoints").mockResolvedValue([]);
  vi.spyOn(useOnlineSavepointStore.getState(), "refresh").mockResolvedValue([]);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const transitions: unknown[] = [];
  const record = (event: Event) => transitions.push([
    host.querySelector("[data-test-workspace]")?.parentElement?.style.visibility,
    (event as CustomEvent).detail?.activeWorkspaceId,
  ]);
  window.addEventListener("mycmux:workspace-visibility-change", record);
  try {
    await act(async () => root.render(<AppShell />));
    expect(host.querySelector("[data-test-workspace]")).not.toBeNull();
    await act(async () => useUiStore.getState().setWorkspaceSetupVisible(true));
    await act(async () => useUiStore.getState().setWorkspaceSetupVisible(false));
    expect(transitions).toEqual([]);
    await act(async () => useDashboardViewStore.getState().openView());
    await act(async () => useDashboardViewStore.getState().openView());
    await act(async () => useDashboardViewStore.getState().close());
    expect(transitions).toEqual([["hidden", undefined], ["visible", undefined]]);
    expect(load).toHaveBeenCalledOnce();
    await act(async () => {
      window.dispatchEvent(new CustomEvent("mycmux:workspace-visibility-change", { detail: { activeWorkspaceId: "fixture" } }));
    });
    expect(load).toHaveBeenCalledTimes(2);
  } finally {
    window.removeEventListener("mycmux:workspace-visibility-change", record);
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
