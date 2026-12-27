// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SettingsDialog from "../../src/components/settings/SettingsDialog";
import { dockLayout, isScreenDocked } from "../../src/lib/settingsDock";
import { useWallpaperCache, EMPTY_WALLPAPER_CACHE } from "../../src/lib/wallpaperCache";
import { useThemeStore } from "../../src/stores/themeStore";
import { useUiStore } from "../../src/stores/uiStore";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("../../src/lib/wallpaperCache", async importOriginal => ({
  ...await importOriginal<typeof import("../../src/lib/wallpaperCache")>(),
  useWallpaperCache: vi.fn(),
  refreshWallpaperCache: vi.fn(),
}));
vi.mock("../../src/components/settings/tabs/KeybindingsTab", () => ({ KeybindingsTab: () => null }));

const at = (viewportWidth: number, rest: { uiFontScale?: number; sidebarWidth?: number; pixelRatio?: number } = {}) =>
  dockLayout({ viewportWidth, uiFontScale: 1, sidebarWidth: 220, pixelRatio: 1, ...rest });

describe("where the docked settings stand", () => {
  it("aligns both ends of compact sliders with the other appearance rows", () => {
    const css = readFileSync("src/components/settings/SettingsDialog.css", "utf8");
    const row = css.match(/\.cmux-set-row\s*\{[^}]*padding: \d+px (\d+px)/)![1];
    const slider = css.match(/\.cmux-set-slide\s*\{[^}]*padding: \d+px (\d+px)/)![1];
    const compact = css.match(/@container \(max-width: 440px\)\s*\{\s*\.cmux-set-slide\s*\{([^}]+)\}/)![1];
    expect(slider).toBe(row);
    expect(compact).not.toMatch(/padding/);
  });

  it("moves the screen aside by the panel and the space around it", () => {
    expect(at(1920)).toEqual({ side: true, panelWidth: 656, shift: 688 });
    expect(at(1920, { uiFontScale: 1.5 })).toEqual({ side: true, panelWidth: 984, shift: 1016 });
    // Smaller text does not narrow the panel.
    expect(at(1920, { uiFontScale: 0.7 })).toEqual({ side: true, panelWidth: 656, shift: 688 });
  });

  it("narrows the panel first to keep both the workspace list and tab switcher visible", () => {
    expect(at(1248)).toEqual({ side: true, panelWidth: 656, shift: 688 });
    expect(at(1247)).toEqual({ side: true, panelWidth: 655, shift: 687 });
    expect(at(1247, { sidebarWidth: 0 })).toEqual({ side: true, panelWidth: 656, shift: 688 });
    for (const width of [1081, 1200, 1248]) {
      for (const sidebarWidth of [220, 280, 560]) {
        const layout = at(width, { sidebarWidth });
        if (!layout.side) throw new Error("side");
        expect(layout.shift).toBe(layout.panelWidth + 32);
        expect(layout.shift + sidebarWidth + 8 + 40).toBeLessThan(width);
        expect(layout.panelWidth).toBeLessThanOrEqual(Math.round(width * 0.6));
      }
    }
  });

  it("ends the shift on a whole device pixel", () => {
    for (const pixelRatio of [1, 1.25, 1.5, 1.75]) {
      const layout = at(1247, { pixelRatio, sidebarWidth: 221 });
      if (!layout.side) throw new Error("side");
      expect(layout.shift * pixelRatio).toBeCloseTo(Math.round(layout.shift * pixelRatio), 8);
    }
  });

  it("stacks the screen over the settings at 1080px and below", () => {
    expect(at(1080)).toEqual({ side: false });
    expect(at(1081)).toMatchObject({ side: true });
  });
});

let host: HTMLDivElement;
let themed: HTMLDivElement;
let screen: HTMLDivElement;
let root: Root;
const close = vi.fn();

function mount(width = 1920, closing = false) {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
  act(() => { root.render(<SettingsDialog closing={closing} onClose={close} onOpenOnlinePanel={() => {}} />); });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("__TAURI_INTERNALS__", { convertFileSrc: (path: string) => path });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.mocked(useWallpaperCache).mockReturnValue({ ...EMPTY_WALLPAPER_CACHE, status: "ready", paths: {} });
  useThemeStore.getState().hydrateSettings({ themeId: "kyokuya" });
  useUiStore.setState({ sidebarCollapsed: false, sidebarWidth: 220, zoomedPaneId: null });
  // The app as AppShell builds it: the screen is a child of the themed root, the dialog another.
  themed = document.createElement("div");
  themed.setAttribute("data-cmux-themed-root", "true");
  screen = document.createElement("div");
  screen.setAttribute("data-cmux-app-screen", "");
  screen.innerHTML = `
    <div data-dnd-workspace-target-id="ws-2"><div class="row"><span class="name">ひかりスタ</span></div>
      <button class="row-close">x</button></div>
    <button class="pane-hidden-tabs">+1</button>
    <button data-trial-tab="t1">t</button>
    <button data-live-tail-tab="t2"><span class="tail">北斗学院</span></button>
    <button class="send">send</button>
    <textarea class="terminal"></textarea>`;
  themed.append(screen);
  document.body.append(themed);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => { root.unmount(); });
  host.remove();
  themed.remove();
  close.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const panel = () => themed.querySelector<HTMLElement>(".cmux-overlay-panel")!;
const backdrop = () => themed.querySelector<HTMLElement>(".cmux-overlay-backdrop")!;
const nav = (label: string) => act(() => {
  [...themed.querySelectorAll<HTMLButtonElement>(".cmux-settings-nav-item")]
    .find(item => item.textContent === label)!.click();
});
const inScreen = <T extends HTMLElement = HTMLElement>(selector: string) => screen.querySelector<T>(selector)!;

// What reaches the app's own handlers, which sit on or under the screen.
function reaches(target: Element, type: string, init: KeyboardEventInit & MouseEventInit = {}) {
  const heard = vi.fn();
  screen.addEventListener(type, heard, true);
  const Kind = type.startsWith("key") ? KeyboardEvent : type === "wheel" ? WheelEvent : MouseEvent;
  const event = new Kind(type, { bubbles: true, cancelable: true, ...init });
  act(() => { target.dispatchEvent(event); });
  screen.removeEventListener(type, heard, true);
  return { heard: heard.mock.calls.length > 0, stopped: event.defaultPrevented };
}

describe("the settings stand beside the running screen", () => {
  it("moves the screen aside without making it inert or faded", () => {
    mount();
    expect(themed.getAttribute("data-settings-dock")).toBe("side");
    expect(themed.style.getPropertyValue("--cmux-dock-shift")).toBe("688px");
    expect(themed.style.getPropertyValue("--cmux-dock-panel-width")).toBe("656px");
    expect(backdrop().getAttribute("data-dock")).toBe("side");
    expect(panel().style.width).toBe("656px");
    expect(screen.hasAttribute("inert")).toBe(false);
    expect(screen.hasAttribute("aria-hidden")).toBe(false);
    expect(themed.querySelector("[data-see-through]")).toBeNull();
  });

  it.each([
    ...[1200, 900, 600].flatMap(width => [0.7, 1, 1.5].map(scale => ({ width, scale, sidebar: 280 }))),
    { width: 1081, scale: 1.5, sidebar: 220 },
    { width: 1081, scale: 1.5, sidebar: 560 },
  ])("keeps the workspace list and slider visible at $width px, scale $scale, sidebar $sidebar", ({ width, scale, sidebar }) => {
    useUiStore.setState({ sidebarWidth: sidebar });
    useThemeStore.getState().setUiFontScale(scale);
    mount(width);
    const side = width > 1080;
    expect(backdrop().getAttribute("data-dock")).toBe(side ? "side" : "below");
    const panelWidth = side ? parseFloat(panel().style.width) : width - 32;
    if (side) {
      const shift = parseFloat(themed.style.getPropertyValue("--cmux-dock-shift"));
      expect(shift).toBe(panelWidth + 32);
      expect(shift + sidebar + 8 + 40).toBeLessThan(width);
    } else {
      expect(panel().style.width).toBe("100%");
      expect(themed.style.getPropertyValue("--cmux-dock-shift")).toBe("");
    }
    expect(reaches(inScreen(".name"), "click")).toEqual({ heard: true, stopped: false });

    const navigation = panel().querySelector("nav")!;
    const above = navigation.parentElement!.style.flexDirection === "column";
    if (width === 600 && scale === 1.5) expect(above).toBe(true);
    if (width === 900) expect(above).toBe(false);
    if (above) {
      expect(navigation.style.width).toBe("100%");
      expect(navigation.style.maxHeight).toBe("30%");
    }
    const row = panel().querySelector('input[aria-label="メニューとボタン"]')!.closest(".cmux-set-slide")!;
    expect([...row.children].map(child => child.textContent)).toEqual(["メニューとボタン", "−", "", "＋", String(scale * 100) + "%"]);
    const em = parseFloat((panel().firstElementChild as HTMLElement).style.getPropertyValue("--cmux-text-13"));
    const body = panel().querySelector('[data-settings-tab-body="appearance"]')!.firstElementChild as HTMLElement;
    // Panel and card borders, body padding and a scrollbar.
    const available = panelWidth - 4 - 2 * parseFloat(body.style.padding) - 10 - (above ? 0 : parseFloat(navigation.style.width));
    const css = readFileSync("src/components/settings/SettingsDialog.css", "utf8");
    const wide = css.match(/\.cmux-set-slide\s*\{\s*display: grid;([^}]+)\}/)![1];
    expect(css).toMatch(/\[data-dock\] \.cmux-set-card\s*\{\s*container-type: inline-size;/);
    const compact = css.match(/@container \(max-width: (\d+)px\)\s*\{\s*\.cmux-set-slide\s*\{([^}]+)\}/)!;
    const rules = available <= Number(compact[1]) ? compact[2] : wide;
    const columns = rules.match(/grid-template-columns: ([\d.]+)em (\d+)px minmax\((\d+)px, 1fr\) (\d+)px ([\d.]+)em/)!;
    const [, name, minus, track, plus, number] = columns.map(Number);
    const gap = Number(rules.match(/gap: (\d+)px/)![1]);
    const padding = Number((rules.match(/padding-inline: (\d+)px/) ?? wide.match(/padding: \d+px (\d+)px/))![1]);
    expect(name).toBeGreaterThanOrEqual(row.firstElementChild!.textContent!.length);
    expect(number).toBeGreaterThanOrEqual(3);
    expect(track).toBeGreaterThanOrEqual(16);
    expect((name + number) * em + minus + track + plus + 4 * gap + 2 * padding).toBeLessThanOrEqual(available);
  });

  it("does not slide the tab heading behind the settings when zoom hides the sidebar", () => {
    useUiStore.setState({ zoomedPaneId: "pane" });
    mount(1081);
    expect(themed.style.getPropertyValue("--cmux-dock-shift")).toBe("681px");
    act(() => { useUiStore.setState({ zoomedPaneId: null }); });
    expect(themed.style.getPropertyValue("--cmux-dock-shift")).toBe("521px");
  });

  it("stacks in a narrow window and follows the window's width", () => {
    mount(1000);
    expect(themed.getAttribute("data-settings-dock")).toBe("below");
    expect(themed.style.getPropertyValue("--cmux-dock-shift")).toBe("");
    expect(panel().style.height).toBe("57%");
    act(() => {
      Object.defineProperty(window, "innerWidth", { value: 1600, configurable: true });
      window.dispatchEvent(new Event("resize"));
    });
    expect(themed.getAttribute("data-settings-dock")).toBe("side");
  });

  it("restores the layout on another settings screen and on closing", () => {
    mount();
    nav("通知");
    expect(themed.hasAttribute("data-settings-dock")).toBe(false);
    expect(themed.style.getPropertyValue("--cmux-dock-shift")).toBe("");
    expect(backdrop().hasAttribute("data-dock")).toBe(false);
    expect(screen.hasAttribute("inert")).toBe(true);
    nav("外観");
    expect(screen.hasAttribute("inert")).toBe(false);
    expect(themed.getAttribute("data-settings-dock")).toBe("side");
    mount(1920, true);
    expect(themed.hasAttribute("data-settings-dock")).toBe(false);
    expect(isScreenDocked()).toBe(true);
    for (const selector of [".send", ".name", ".pane-hidden-tabs", "[data-trial-tab]"]) {
      expect(reaches(inScreen(selector), "click")).toEqual({ heard: false, stopped: true });
    }
    expect(reaches(inScreen(".terminal"), "keydown", { key: "a" }).heard).toBe(false);
    act(() => { root.render(null); });
    expect(isScreenDocked()).toBe(false);
    expect(reaches(inScreen(".send"), "click").heard).toBe(true);
  });

  it("lets the screen switch workspaces and tabs and scroll", () => {
    mount();
    for (const selector of [".name", ".pane-hidden-tabs", "[data-trial-tab]", ".tail"]) {
      expect(reaches(inScreen(selector), "click"), selector).toEqual({ heard: true, stopped: false });
    }
    expect(reaches(inScreen(".terminal"), "wheel")).toEqual({ heard: true, stopped: false });
    expect(reaches(inScreen(".terminal"), "wheel", { ctrlKey: true })).toEqual({ heard: false, stopped: true });
  });

  it("keeps clicks, drags, typed characters and Escape from the app", () => {
    mount();
    for (const [selector, type] of [
      [".send", "click"], [".row-close", "click"], [".terminal", "click"], [".terminal", "mousedown"],
      [".terminal", "contextmenu"], [".terminal", "mousemove"], [".name", "pointerdown"], [".name", "dblclick"],
      [".terminal", "keydown"], [".terminal", "keypress"], [".terminal", "paste"], [".terminal", "beforeinput"],
      [".terminal", "compositionend"],
    ]) {
      expect(reaches(inScreen(selector), type, { key: "a" }), `${type} ${selector}`).toEqual({ heard: false, stopped: true });
    }
    expect(reaches(inScreen(".terminal"), "keydown", { key: "Escape" }).heard).toBe(false);
    expect(close).not.toHaveBeenCalled();
  });

  it("keeps the keyboard when switching a tab focuses its terminal", () => {
    mount();
    act(() => { inScreen(".terminal").focus(); });
    expect(document.activeElement).toBe(panel());
  });

  it("switches from the list of other tabs without closing or pinning any", () => {
    mount();
    const menu = document.createElement("div");
    menu.className = "pane-tab-menu";
    menu.innerHTML = `<div class="pane-tab-menu-row"><span class="label">北斗学院</span><button class="pin">p</button></div>`;
    themed.append(menu);
    const heard = vi.fn();
    menu.addEventListener("click", heard);
    act(() => { menu.querySelector<HTMLElement>(".pin")!.click(); });
    expect(heard).not.toHaveBeenCalled();
    act(() => { menu.querySelector<HTMLElement>(".label")!.click(); });
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it("leaves the panel's own controls alone", () => {
    mount();
    nav("通知");
    nav("外観");
    expect(themed.querySelector('[data-settings-tab-body="appearance"]')).not.toBeNull();
  });
});

describe("a text size being dragged", () => {
  it("leaves the settings at the committed size until it is let go", () => {
    mount();
    const held = () => panel().firstElementChild as HTMLElement;
    const before = held().style.getPropertyValue("--cmux-text-13");
    act(() => { useThemeStore.getState().previewDrag({ uiFontScale: 1.5 }); });
    expect(held().style.getPropertyValue("--cmux-text-13")).toBe(before);
    expect(panel().style.width).toBe("656px");
    act(() => {
      useThemeStore.getState().setUiFontScale(1.5);
      useThemeStore.getState().previewDrag(null);
    });
    expect(held().style.getPropertyValue("--cmux-text-13")).not.toBe(before);
    expect(panel().style.width).toBe("984px");
  });
});

describe("the sheet that moves the screen", () => {
  const css = readFileSync("src/global.css", "utf8").replace(/\r\n/g, "\n");

  it("shifts only the screen, by transform, and fades nothing", () => {
    expect(css).toContain('[data-settings-dock="side"] > [data-cmux-app-screen] {\n  transform: translateX(var(--cmux-dock-shift));\n}');
    expect(css).not.toContain("see-through");
    const shell = readFileSync("src/components/layout/AppShell.tsx", "utf8");
    expect(shell).toContain('<div data-cmux-app-screen=""');
  });
});
