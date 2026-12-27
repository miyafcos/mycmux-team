// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  runAutoSweep: vi.fn(() => Promise.resolve(undefined)),
}));

vi.mock("../../src/components/layout/tabSweepAuto", () => ({ runAutoSweep: mocks.runAutoSweep }));
vi.mock("../../src/components/layout/TabSweepPanel", () => ({
  TabSweepPanel: ({ open, visible }: { open: boolean; visible: boolean }) => (
    <div data-tab-sweep-panel-mock="true" data-open={String(open)} data-visible={String(visible)} />
  ),
}));

import { TabSweepButton } from "../../src/components/layout/TabSweepButton";
import { LayoutMinimapPanel } from "../../src/components/dashboard/LayoutMinimapPanel";
import { isMacPlatform } from "../../src/lib/keybindings";
import { TAB_SWEEP_OPEN_EVENT, openTabSweepInDashboard } from "../../src/components/layout/tabSweep";
import { useDashboardViewStore } from "../../src/stores/dashboardViewStore";
import { useUiStore } from "../../src/stores/uiStore";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.runAutoSweep.mockClear();
  useDashboardViewStore.setState({ open: false, minimapCollapsed: false });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  useDashboardViewStore.setState({ open: false });
});

function DashboardSweepHost() {
  const dashboardOpen = useDashboardViewStore((state) => state.open);
  const collapsed = useDashboardViewStore((state) => state.minimapCollapsed);
  return dashboardOpen ? (
    <LayoutMinimapPanel collapsed={collapsed} workspaces={[]} displayStateByTabId={new Map()}
      selectedTabId={null} activePaneSessionId={null} onSelect={() => {}} />
  ) : null;
}

describe("TabSweepButton", () => {
  it("starts the sweep from the minimap footer control and opens details from the event", async () => {
    await act(async () => root.render(<TabSweepButton />));
    const button = container.querySelector<HTMLButtonElement>("[aria-label='タブ掃除']")!;
    expect(button.classList.contains("cmux-minimap-tab-sweep-button")).toBe(true);

    await act(async () => button.click());
    expect(mocks.runAutoSweep).toHaveBeenCalledTimes(1);

    await act(async () => window.dispatchEvent(new Event(TAB_SWEEP_OPEN_EVENT)));
    expect(container.querySelector("[data-tab-sweep-panel-mock='true']")?.getAttribute("data-open")).toBe("true");
  });

  it("opens the dashboard before delivering the sweep event when it was closed", async () => {
    vi.useFakeTimers();
    await act(async () => root.render(<DashboardSweepHost />));
    expect(container.querySelector("[data-tab-sweep-panel-mock='true']")).toBeNull();

    await act(async () => openTabSweepInDashboard());
    expect(useDashboardViewStore.getState().open).toBe(true);

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(container.querySelector("[data-tab-sweep-panel-mock='true']")?.getAttribute("data-open")).toBe("true");
  });

  it.each([false, true])("opens the manual sweep with the map still collapsed (dashboard already open: %s)", async alreadyOpen => {
    vi.useFakeTimers();
    useDashboardViewStore.setState({ open: alreadyOpen, minimapCollapsed: true });
    await act(async () => root.render(<DashboardSweepHost />));
    if (alreadyOpen) {
      await act(async () => {
        document.body.dispatchEvent(new KeyboardEvent("keydown", {
          key: "K", code: "KeyK", ctrlKey: !isMacPlatform(), metaKey: isMacPlatform(),
          shiftKey: true, bubbles: true, cancelable: true,
        }));
      });
    } else {
      await act(async () => openTabSweepInDashboard());
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(useDashboardViewStore.getState().minimapCollapsed).toBe(true);
    expect(container.querySelector(".cmux-minimap-footer")).toBeNull();
    expect(container.querySelector("[data-tab-sweep-panel-mock]")?.getAttribute("data-open")).toBe("true");
    expect(mocks.runAutoSweep).not.toHaveBeenCalled();
  });

  it("does not intercept the sweep shortcut from a title bar dialog", async () => {
    await act(async () => root.render(<>
      <TabSweepButton />
      <div data-cmux-hide-during-pane-zoom="true">
        <div role="dialog" className="cmux-popover-panel" tabIndex={-1} />
      </div>
    </>));
    const dialog = container.querySelector<HTMLElement>("[role=dialog]")!;
    dialog.focus();
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent("keydown", {
        key: "K", code: "KeyK", ctrlKey: !isMacPlatform(), metaKey: isMacPlatform(), shiftKey: true, bubbles: true,
      }));
    });
    expect(container.querySelector("[data-tab-sweep-panel-mock]")?.getAttribute("data-open")).toBe("false");
  });

  it.each([true, false])("answers its shortcut over the setup screen only from an open dashboard (open=%s)", async open => {
    useDashboardViewStore.setState({ open });
    useUiStore.setState({ workspaceSetupVisible: true });
    try {
      await act(async () => root.render(<TabSweepButton />));
      await act(async () => {
        document.body.dispatchEvent(new KeyboardEvent("keydown", {
          key: "K", code: "KeyK", ctrlKey: !isMacPlatform(), metaKey: isMacPlatform(), shiftKey: true, bubbles: true,
        }));
      });
      expect(container.querySelector("[data-tab-sweep-panel-mock]")?.getAttribute("data-open")).toBe(String(open));
    } finally {
      useUiStore.setState({ workspaceSetupVisible: false });
      useDashboardViewStore.setState({ open: false });
    }
  });

  it("keeps an open dashboard open while delivering the sweep event", async () => {
    vi.useFakeTimers();
    useDashboardViewStore.setState({ open: true });
    await act(async () => root.render(<DashboardSweepHost />));

    await act(async () => openTabSweepInDashboard());
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(useDashboardViewStore.getState().open).toBe(true);
    expect(container.querySelector("[data-tab-sweep-panel-mock='true']")?.getAttribute("data-open")).toBe("true");
  });
});
