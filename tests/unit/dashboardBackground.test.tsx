// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { getTheme, THEMES } from "../../src/components/theme/themeDefinitions";
import { contrastRatio } from "../../src/components/theme/colorContrast";
import { readingPlan } from "../../src/lib/theme/readingSurfaces";
import { DEFAULT_THEME_BACKGROUND, READABLE_THEME_BACKGROUND } from "../../src/lib/themeBackgrounds";
import { compositeOver } from "../../src/lib/theme/oklab";
import { surfaceInk, backgroundPixel, sampleImage } from "../../src/lib/theme/surfaceInk";
import { dashboardSceneInk } from "../../src/components/dashboard/dashboardBackground";
import { DetachedDashboardSurface } from "../../src/components/dashboard/DetachedDashboardSurface";
import { useDashboardViewStore } from "../../src/stores/dashboardViewStore";
import { useThemeStore } from "../../src/stores/themeStore";

vi.mock("../../src/components/theme/WinterNightBackground", () => ({
  WinterNightBackground: ({ sceneId }: { sceneId: string }) => <canvas data-scene={sceneId} />,
}));
vi.mock("../../src/components/dashboard/DashboardView", () => ({
  DashboardView: () => <div className="cmux-dashboard-view" />,
}));
vi.mock("../../src/lib/wallpaperCache", async original => ({
  ...await original<typeof import("../../src/lib/wallpaperCache")>(),
  useWallpaperCache: () => ({ paths: { snowy: "cached.webp" } }),
  refreshWallpaperCache: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", async original => ({
  ...await original<typeof import("@tauri-apps/api/core")>(), convertFileSrc: (path: string) => "asset://localhost/" + path,
}));

describe("dashboard artwork", () => {
  it("honors the explicit dashboard background choice while preserving forced colors", () => {
    const css = readFileSync("src/components/dashboard/DashboardBackground.css", "utf8");
    expect(css).not.toContain("prefers-reduced-transparency");
    expect(css).toMatch(/@media\s*\(forced-colors:\s*active\)\s*\{\s*\.cmux-dashboard-view\[data-dashboard-background="true"\]\s*\{\s*background:\s*var\(--cmux-bg-solid\)/);
  });

  it("keeps the main sidebar, divider, workspace, stopped conversations and status bar behind the artwork out of view", () => {
    const shell = readFileSync("src/components/layout/AppShell.tsx", "utf8");
    const css = readFileSync("src/components/dashboard/DashboardBackground.css", "utf8");
    expect(shell.match(/<AppBackgroundLayer\b/g)).toHaveLength(1);
    expect(shell).toContain('dashboardOpen && themeBackground.showOnDashboard === true');
    expect(shell.match(/data-dashboard-underlay=/g)).toHaveLength(5);
    expect(shell).toMatch(/<div data-dashboard-underlay=\{dashboardWallpaper \|\| undefined\}>\s*<ResumeSessionsPanel \/>/);
    expect(css).toContain("[data-dashboard-underlay], [data-sidebar-resizer], .cmux-grouping-status-bar");
    expect(css).toContain("opacity: 0");
    expect(css).toContain("visibility: hidden");
    expect(css).toContain("var(--cmux-text) 92%");
    expect(css).toContain("--dashboard-panel: var(--cmux-surface)");
    expect(css).toContain("background: var(--dashboard-panel, var(--cmux-surface-solid))");
    for (const panel of [".cmux-dashboard-chat-pane", ".cmux-dashboard-chat-column", ".cmux-dash-list", ".cmux-dashboard-right-pane", ".cmux-minimap-panel"]) {
      expect(css.split("}").find(rule => rule.includes(panel))).toContain("background: transparent");
    }
  });

  it("paints the active column line only when several columns share the background", () => {
    const css = readFileSync("src/components/dashboard/DashboardBackground.css", "utf8");
    const rule = css.match(/([^{}]+)\{\s*box-shadow:\s*inset 0 -2px var\(--cmux-chat-column-color,/);
    const view = document.createElement("div");
    view.className = "cmux-dashboard-view";
    view.dataset.dashboardBackground = "true";
    view.innerHTML = `<div class="cmux-dashboard-chat-columns" data-visible-columns="1">
      <article class="cmux-dashboard-chat-column is-active"><header class="cmux-dashboard-chat-header"></header></article>
    </div>`;
    const header = view.querySelector("header")!;
    expect(header.matches(rule![1]!.trim())).toBe(false);
    view.firstElementChild!.setAttribute("data-visible-columns", "2");
    expect(header.matches(rule![1]!.trim())).toBe(true);
    header.parentElement!.classList.remove("is-active");
    expect(header.matches(rule![1]!.trim())).toBe(false);
  });

  it("removes the solid layer behind each column reply, not the input or drop highlight", () => {
    const css = readFileSync("src/components/dashboard/DashboardBackground.css", "utf8");
    const normal = css.split("@media (forced-colors: none)")[1]!.split("@media")[0]!;
    const selectors = Array.from(normal.matchAll(/([^{}]+)\{\s*background:\s*transparent;\s*\}/g), match => match[1]!.trim());
    const solidFocus = normal.match(/([^{}]+)\{\s*--cmux-surface-raised:\s*var\(--cmux-surface-solid\);\s*\}/)![1]!.trim();
    const view = document.createElement("div");
    view.className = "cmux-dashboard-view";
    view.innerHTML = `<section class="cmux-dashboard-chat-pane">
      <article class="cmux-dashboard-chat-column"><div class="cmux-dashboard-composer"><div class="cmux-composer-shell is-focused"></div></div></article>
      <article class="cmux-dashboard-chat-column"><div class="cmux-dashboard-composer"></div></article>
    </section><aside class="cmux-your-turn-overlay"><div class="cmux-dashboard-composer"></div></aside>`;
    const elements = Array.from(view.querySelectorAll("*"));
    const transparent = () => elements.filter(element => selectors.some(selector => element.matches(selector)));
    const [composer, second] = view.querySelectorAll("section .cmux-dashboard-composer");
    const shell = composer!.firstElementChild!;
    expect(transparent()).toEqual([]);
    expect(shell.matches(solidFocus)).toBe(false);
    view.dataset.dashboardBackground = "true";
    expect(transparent()).toEqual([composer, second]);
    expect(elements.filter(element => element.matches(solidFocus))).toEqual([shell]);
    composer!.classList.add("is-mention-drop-over");
    expect(transparent()).toEqual([second]);
  });

  it("gives the expanded archive body an opaque surface only over dashboard artwork", () => {
    const css = readFileSync("src/components/dashboard/DashboardBackground.css", "utf8");
    const normal = css.split("@media (forced-colors: none)")[1]!.split("@media")[0]!;
    const body = normal.split("}").find(rule => rule.includes(".cmux-archive-body"));
    expect(body?.split("{")[0]?.trim()).toBe('.cmux-dashboard-view[data-dashboard-background="true"] .cmux-archive-body');
    expect(body).toContain("background: var(--cmux-surface-solid)");
    for (const { id, chrome } of THEMES) {
      expect(contrastRatio(chrome.text, chrome.surface), id).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("keeps body and quiet text readable at the home reading minimum on every shipped theme", () => {
    for (const theme of THEMES) {
      const { surface, text } = theme.chrome;
      const { panelOpacity } = readingPlan(theme, { ...READABLE_THEME_BACKGROUND, mode: "scene", panelOpacity: 0.1 }).paint;
      expect(panelOpacity, theme.id).toBeLessThan(1);
      for (const backdrop of ["#000000", "#ffffff"]) {
        const host = compositeOver(surface, panelOpacity, backdrop);
        for (const ink of [text, compositeOver(text, 0.92, surface)]) {
          expect(contrastRatio(ink, host), theme.id).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it("selects ink using the composited scene and keeps the prior colour near the boundary", () => {
    const theme = getTheme("geppaku");
    const bg = { ...DEFAULT_THEME_BACKGROUND, mode: "scene" as const, sceneId: "lantern-river" as const,
      showOnDashboard: true, surfacePolicy: "direct-v2" as const, panelOpacity: 0.25 };
    expect(dashboardSceneInk(theme, bg)).toBe("#ffffff");
    expect(dashboardSceneInk(theme, { ...bg, sceneTone: 0.82 })).toBe("#000000");
    expect(dashboardSceneInk(theme, { ...bg, sceneOpacity: 0 })).toBe("#000000");
    expect(surfaceInk("#757575", "#ffffff")).toBe("#ffffff");
    expect(surfaceInk("#757575", "#000000")).toBe("#000000");
    expect(surfaceInk("#eeeeee", "#ffffff")).toBe("#000000");
    expect(surfaceInk("#202020", "#000000")).toBe("#ffffff");
  });

  it("samples the image, then applies photo opacity and the tone layer before choosing exposed ink", () => {
    const theme = getTheme("geppaku");
    const bg = { ...DEFAULT_THEME_BACKGROUND, mode: "image" as const, imagePath: "local.png", wallpaperTone: 0 };
    const dark = sampleImage(new Uint8ClampedArray([0, 0, 0, 255, 22, 22, 22, 255]));
    expect(surfaceInk(backgroundPixel(theme, bg, dark))).toBe("#ffffff");
    expect(surfaceInk(backgroundPixel(theme, bg, "#ffffff"))).toBe("#000000");
    expect(surfaceInk(backgroundPixel(theme, { ...bg, imageOpacity: 0 }, dark))).toBe("#000000");
    expect(surfaceInk(backgroundPixel(theme, { ...bg, wallpaperTone: -0.8 }, "#ffffff"))).toBe("#ffffff");
  });

  it("changes only exposed ink on a dark scene behind a transparent light theme", () => {
    const theme = getTheme("geppaku");
    const scene = { ...DEFAULT_THEME_BACKGROUND, mode: "scene", sceneId: "summer-seaside", showOnDashboard: true, panelOpacity: 0.1 } as const;
    expect(dashboardSceneInk(theme, scene)).toBe("#ffffff");
    expect(dashboardSceneInk(getTheme("hanabi"), scene)).toBeUndefined();
    for (const change of [{ showOnDashboard: false }, { solidSurfaces: true }, { panelOpacity: 1 },
      { surfacePolicy: "readable-v1" }, { mode: "image", imagePath: "fixture.png" }] as const) {
      expect(dashboardSceneInk(theme, { ...scene, ...change })).toBeUndefined();
    }
  });

  it("paints one shared layer in a detached host only while open and opted in", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    const root = createRoot(host);
    const set = useThemeStore.getState().setThemeBackground;
    const layer = () => host.querySelector<HTMLElement>("[data-cmux-app-background]");
    try {
      useDashboardViewStore.setState({ open: true });
      await act(async () => { root.render(<DetachedDashboardSurface><textarea /></DetachedDashboardSurface>); });
      const terminal = host.querySelector<HTMLElement>("[data-detached-terminal]")!;
      expect(terminal.style.visibility).toBe("hidden");
      expect(layer()).toBeNull();
      await act(async () => { set({ showOnDashboard: true, mode: "scene", sceneId: "summer-seaside", solidSurfaces: false }); });
      await act(async () => { await vi.dynamicImportSettled(); });
      expect(host.querySelectorAll("canvas[data-scene=summer-seaside]")).toHaveLength(1);
      expect(host.querySelectorAll("[data-cmux-app-background]")).toHaveLength(1);
      await act(async () => { set({ mode: "image", imagePath: "sample.png" }); });
      expect(layer()?.innerHTML).toContain("sample.png");
      expect(host.querySelectorAll("canvas")).toHaveLength(0);
      await act(async () => { set({ mode: "preset", presetId: "snowy" }); });
      expect(layer()?.innerHTML).toContain("cached.webp");
      await act(async () => { set({ mode: "solid" }); });
      expect(layer()?.dataset.cmuxAppBackground).toBe("solid");
      await act(async () => { useDashboardViewStore.setState({ open: false }); });
      expect(layer()).toBeNull();
      expect(terminal.style.visibility).toBe("visible");
    } finally {
      await act(async () => root.unmount());
      useThemeStore.getState().resetThemeBackground();
      vi.unstubAllGlobals();
    }
  });
});
