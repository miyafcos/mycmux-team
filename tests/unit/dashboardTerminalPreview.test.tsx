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
import { useThemeStore } from "../../src/stores/themeStore";
import { useUiStore } from "../../src/stores/uiStore";

vi.mock("../../src/components/workspace/WorkspaceView", () => ({ default: () => null }));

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
    const sample = (id: string) => host.querySelector<HTMLElement>(`[data-surface-thumbnail="${id}"] .bg-terminal`)!.style.color;
    const css = document.createElement("span").style;
    css.color = normal;
    expect.soft(sample("custom")).toBe(css.color);
    expect.soft(terminalForeground()).toBe(normal);
    css.color = useThemeStore.getState().theme.terminal.foreground;
    expect(sample("solid")).toBe(css.color);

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
