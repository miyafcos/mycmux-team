// @vitest-environment jsdom
import { ipc } from "./fixtures/accountManagementAppShell";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import AppShell from "../../src/components/layout/AppShell";
import { resolveTerminalTheme } from "../../src/components/terminal/terminalOptions";
import { DEFAULT_THEME_BACKGROUND } from "../../src/lib/themeBackgrounds";
import { readLiveTerminalAppearance, useCompositionStore } from "../../src/stores/compositionStore";
import { useDashboardViewStore } from "../../src/stores/dashboardViewStore";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { useKeybindingStore } from "../../src/stores/keybindingStore";
import { useThemeStore } from "../../src/stores/themeStore";
import { useUiStore } from "../../src/stores/uiStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";
import { OVERLAY_EXIT_MS } from "../../src/hooks/useDeferredUnmount";
import { isScreenDocked } from "../../src/lib/settingsDock";

vi.mock("../../src/components/workspace/WorkspaceView", () => ({ default: () => null }));

it("previews the scale on the running shell while keeping workspace keys and zoom out of the settings", async () => {
  ipc.current = ipc.child = "main";
  ipc.confirm.mockResolvedValue(false);
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("innerWidth", 1920);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const theme = useThemeStore.getState();
  useWorkspaceListStore.setState({ activeWorkspaceId: "w", workspaces: [{
    id: "w", name: "Sample", gridTemplateId: "1x1", createdAt: 1, status: "running",
    panes: [{ id: "pane", sessionId: "session", activeTabId: "tab", agentId: "shell-starter",
      tabs: [{ id: "tab", type: "terminal", agentId: "shell-starter", sessionId: "session" }] }],
  }] });
  try {
    await act(async () => root.render(<AppShell />));
    await act(async () => {
      theme.hydrateSettings({ themeId: "kyokuya", fontSize: 14, uiFontScale: 1 });
      useUiStore.getState().requestSettingsTab("appearance");
    });
    const shell = host.querySelector<HTMLElement>("[data-cmux-themed-root]")!;
    const screen = shell.querySelector<HTMLElement>("[data-cmux-app-screen]")!;
    const settings = shell.querySelector<HTMLElement>(".cmux-overlay-panel > div")!;
    const scale = settings.querySelector<HTMLInputElement>('input[aria-label="メニューとボタン"]')!;
    const sizes = () => [shell, settings].map(element => element.style.getPropertyValue("--cmux-text-13"));
    expect(sizes()).toEqual(["13px", "13px"]);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(scale, "150");
      scale.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(sizes()).toEqual(["20px", "13px"]);
    expect(shell.style.getPropertyValue("--cmux-dash-font-size")).toBe("21px");
    await act(async () => { scale.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(sizes()).toEqual(["20px", "20px"]);
    const button = settings.querySelector<HTMLButtonElement>('button[aria-label="端末を大きく"]')!;
    const closeKey = new KeyboardEvent("keydown", {
      key: "W", code: "KeyW", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
    });
    expect(useKeybindingStore.getState().getActionsForEvent(closeKey)).toContain("workspace.close");
    const zoom = () => screen.dispatchEvent(new WheelEvent("wheel", {
      deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true,
    }));
    await act(async () => {
      button.focus();
      button.dispatchEvent(closeKey);
      zoom();
      await vi.advanceTimersByTimeAsync(40);
    });
    expect(ipc.confirm).not.toHaveBeenCalled();
    expect(useThemeStore.getState().fontSize).toBe(14);
    expect(document.activeElement).toBe(button);
    await act(async () => {
      button.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(isScreenDocked()).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(OVERLAY_EXIT_MS + 1); });
    expect(isScreenDocked()).toBe(false);
    await act(async () => {
      zoom();
      await vi.advanceTimersByTimeAsync(40);
    });
    expect(useThemeStore.getState().fontSize).toBe(15);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    useThemeStore.setState(theme);
    useWorkspaceListStore.setState({ activeWorkspaceId: null, workspaces: [] });
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

function terminalForeground() {
  const { mediaActive, terminalOpacity } = readLiveTerminalAppearance();
  return resolveTerminalTheme(useThemeStore.getState().theme.terminal, terminalOpacity, mediaActive,
    useCompositionStore.getState().terminalBackdrop).foreground;
}

it.each(["scene", "image"] as const)("keeps the manual terminal preview accurate over a dashboard %s", async mode => {
  ipc.current = ipc.child = "main";
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const advanced = useSettingsStore.getState().appearanceAdvancedOpen;
  try {
    await act(async () => root.render(<AppShell />));
    await act(async () => useThemeStore.getState().hydrateSettings({
      themeId: "geppaku",
      themeTweaks: { background: {
        ...DEFAULT_THEME_BACKGROUND, mode, surfacePolicy: "direct-v2", showOnDashboard: true,
        sceneOpacity: 1, sceneTone: -0.85, imagePath: "fixture.png", wallpaperTone: -0.85,
        terminalOpacity: 0, panelOpacity: 0.1,
      } },
    }));
    const shell = host.querySelector<HTMLElement>("[data-cmux-themed-root]")!;
    const normal = terminalForeground();
    expect(normal).toBe("#ffffff");
    expect(shell.dataset.thinTerminal).toBe(normal);

    await act(async () => useDashboardViewStore.getState().openView());
    await act(async () => {
      useSettingsStore.setState({ appearanceAdvancedOpen: true });
      useUiStore.getState().requestSettingsTab("appearance");
    });
    expect(shell.dataset.dashboardWallpaper).toBe("true");
    expect(shell.dataset.thinPanel).toBeUndefined();
    expect(shell.dataset.thinTerminal).toBeUndefined();
    expect(terminalForeground()).toBe(normal);

    await act(async () => useDashboardViewStore.getState().close());
    expect(terminalForeground()).toBe(normal);
    expect(shell.dataset.thinTerminal).toBe(normal);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    useDashboardViewStore.getState().close();
    useSettingsStore.setState({ appearanceAdvancedOpen: advanced });
    useCompositionStore.setState({ mediaActive: false, terminalBackdrop: undefined });
    vi.unstubAllGlobals();
  }
});
