import { readingPlan } from "../../src/lib/theme/readingSurfaces";
// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeBackgroundPanel } from "../../src/components/theme/ThemeBackgroundPanel";
import { HANABI_SCENES } from "../../src/lib/hanabiScenes";
import { DEFAULT_THEME_BACKGROUND } from "../../src/lib/themeBackgrounds";
import {
  EMPTY_WALLPAPER_CACHE, clearWallpaperCache, downloadWallpaper, useWallpaperCache,
} from "../../src/lib/wallpaperCache";
import { displayedBackground, useThemeStore } from "../../src/stores/themeStore";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("../../src/lib/wallpaperCache", async importOriginal => ({
  ...await importOriginal<typeof import("../../src/lib/wallpaperCache")>(),
  useWallpaperCache: vi.fn(),
  refreshWallpaperCache: vi.fn(),
  clearWallpaperCache: vi.fn(),
  downloadWallpaper: vi.fn(),
}));

// Exercise a full catalog even on branches where only the original scenes
// are available. Rendering separate artwork is outside this interaction test.
vi.mock("../../src/lib/hanabiScenes", async importOriginal => {
  const scenes = await importOriginal<typeof import("../../src/lib/hanabiScenes")>();
  const choices = [...scenes.HANABI_SCENES];
  while (choices.length < 11) {
    const id = `example-${choices.length + 1}` as typeof choices[number]["id"];
    choices.push({ id, label: `場面 ${choices.length + 1}` });
  }
  return {
    HANABI_SCENES: choices,
    normalizeHanabiSceneId: (id: unknown) => choices.find(scene => scene.id === id)?.id ?? scenes.normalizeHanabiSceneId(id),
  };
});

const current = useThemeStore.getState;
const saved = () => current().themeTweaks.background;
const initial = { ...DEFAULT_THEME_BACKGROUND, mode: "scene", sceneId: "summer-seaside", terminalOpacity: 0.31 };
let host: HTMLDivElement;
let root: Root;

function Panel() {
  const background = useThemeStore(s => s.themeTweaks.background);
  const update = useThemeStore(s => s.setThemeBackground);
  return <ThemeBackgroundPanel background={background} setThemeBackground={update} />;
}

function button(text: string) {
  const target = [...host.querySelectorAll("button")].find(node => node.textContent === text);
  if (!target) throw Error(text);
  return target;
}

function click(text: string) {
  act(() => { button(text).click(); });
}

function startDownload() {
  let finish!: (value: string) => void;
  vi.mocked(downloadWallpaper).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  click("クラゲ");
  expect(downloadWallpaper).toHaveBeenCalledWith("jellyfish");
  return async () => { await act(async () => { finish("jellyfish.webp"); }); };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("__TAURI_INTERNALS__", { convertFileSrc: (path: string) => path });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.mocked(useWallpaperCache).mockReturnValue({ ...EMPTY_WALLPAPER_CACHE, status: "ready", paths: { snowy: "snowy.webp" } });
  current().hydrateSettings({ themeId: "hanabi", themeTweaks: { background: initial } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => { root.render(<Panel />); });
});

afterEach(() => {
  act(() => { root.unmount(); });
  host.remove();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

describe("background trial in the settings panel", () => {
  it("controls the scene itself and its black or white overlay independently of the surface", () => {
    const controls = [...host.querySelectorAll<HTMLInputElement>(".bg-scene-adjust input[type=range]")];
    expect(controls.map(input => [input.min, input.max, input.value])).toEqual([["0", "100", "100"], ["-85", "85", "0"]]);
    const set = (field: HTMLInputElement, value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    set(controls[0], "30");
    set(controls[1], "-25");
    expect(saved()).toMatchObject({ sceneOpacity: 0.3, sceneTone: -0.25, terminalOpacity: 0.31 });
    set(controls[1], "15");
    expect(saved()).toMatchObject({ sceneTone: 0.15 });
  });

  it("opts into the dashboard background independently, round-trips it and restores the opaque default", () => {
    const label = [...host.querySelectorAll("label")].find(node => node.textContent?.includes("ダッシュボードにも背景を出す"))!;
    const toggle = label.querySelector("input")!;
    expect(toggle.checked).toBe(false);
    expect(document.getElementById(toggle.getAttribute("aria-describedby")!)?.textContent).toContain("配置図");
    expect(document.getElementById(toggle.getAttribute("aria-describedby")!)?.textContent).toContain("会話とパネル");
    const before = saved();
    act(() => toggle.click());
    expect(saved()).toEqual({ ...before, showOnDashboard: true });
    const stored = JSON.parse(JSON.stringify(current().themeTweaks));
    act(() => { current().hydrateSettings({ themeId: "hanabi", themeTweaks: stored }); });
    expect(toggle.checked).toBe(true);
    act(() => toggle.click());
    expect(saved()).toEqual(before);
    act(() => { current().hydrateSettings({ themeTweaks: { background: { ...before, showOnDashboard: "true" } } }); });
    expect(toggle.checked).toBe(false);
    act(() => toggle.click());
    click("背景を初期化");
    expect(toggle.checked).toBe(false);
  });

  it("keeps a dashboard preview out of saved preferences until adoption", () => {
    click("読みやすい設定を試す");
    const label = [...host.querySelectorAll("label")].find(node => node.textContent?.includes("ダッシュボードにも背景を出す"))!;
    act(() => label.querySelector("input")!.click());
    expect(displayedBackground(current()).showOnDashboard).toBe(true);
    expect(saved().showOnDashboard).toBeUndefined();
    click("キャンセル");
    expect(displayedBackground(current()).showOnDashboard).toBeUndefined();
  });

  it("returns focus on Escape and leaves no draft after the panel closes", () => {
    const original = saved();
    expect(host.textContent).toContain("今の見え方を使用中");
    click("読みやすい設定を試す");
    expect(document.activeElement).toBe(button("採用"));
    click("背景を初期化");
    expect(displayedBackground(current()).mode).toBe("solid");
    expect(saved()).toBe(original);
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { document.dispatchEvent(escape); });
    expect(escape.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(button("読みやすい設定を試す"));
    expect(displayedBackground(current())).toBe(original);
    click("読みやすい設定を試す");
    click("冬の夜空");
    act(() => { root.render(null); });
    expect(current().backgroundPreview).toBeNull();
    expect(displayedBackground(current())).toBe(original);
  });

  it("keeps a composing Escape local to the editor, then commits only the displayed choice", () => {
    click("読みやすい設定を試す");
    click("冬の夜空");
    const escape = new KeyboardEvent("keydown", { key: "Escape", isComposing: true, cancelable: true });
    act(() => { document.dispatchEvent(escape); });
    expect(escape.defaultPrevented).toBe(false);
    expect(saved()).toEqual(initial);
    const choice = displayedBackground(current());
    click("採用");
    expect(saved()).toEqual(choice);
    expect(saved()).toMatchObject({ surfacePolicy: "direct-v2", sceneId: "winter-night",
      terminalOpacity: readingPlan(current().theme, { ...initial, mode: "scene", sceneId: "winter-night", surfacePolicy: "readable-v1" }).paint.terminalOpacity });
    expect(host.textContent).not.toContain("読みやすい設定を試す");
    click("背景を初期化");
    expect(button("背景を初期化").disabled).toBe(true);
    click("テーマの単色");
    expect(button("背景を初期化").disabled).toBe(true);
    expect(saved().backgroundCustomized).toBeUndefined();
    expect(saved().surfacePolicy).toBe("direct-v2");
  });

  it("moves through all eleven cards in display order with exactly one tab stop", () => {
    const cards = [...host.querySelectorAll<HTMLButtonElement>("[data-scene-id]")];
    expect(cards).toHaveLength(11);
    expect(cards.map(card => card.textContent)).toEqual(HANABI_SCENES.map(scene => scene.label));
    cards[1].focus();
    function press(key: string, index: number) {
      act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
      expect(document.activeElement).toBe(cards[index]);
      expect(cards.filter(card => card.tabIndex === 0)).toEqual([cards[index]]);
      expect(saved().sceneId).toBe(HANABI_SCENES[index].id);
    }
    press("Home", 0);
    for (let i = 1; i < cards.length; i++) press("ArrowRight", i);
    press("ArrowDown", 0);
    press("ArrowUp", 10);
    press("ArrowLeft", 9);
    press("End", 10);
    expect(saved().terminalOpacity).toBe(initial.terminalOpacity);
  });
});

describe("finding and restoring a background", () => {
  function searchFor(text: string) {
    const input = host.querySelector<HTMLInputElement>('input[type="search"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    return input;
  }

  it("marks the selected scene beside its name and explains how to reveal hidden artwork", () => {
    act(() => { current().setThemeBackground({ solidSurfaces: true }); });
    click("山あいの温泉街");
    const selected = host.querySelector('[data-scene-id][aria-checked="true"]')!;
    expect(selected.querySelector(".bg-choice-name")?.textContent).toBe("山あいの温泉街");
    expect(selected.querySelector(".bg-choice-name .bg-check")).not.toBeNull();
    expect(host.querySelector(".bg-sources")?.textContent).toContain("背景を再び見せる");
    expect(saved()).toMatchObject({ sceneId: "onsen-autumn", solidSurfaces: true });
    click("背景を再び見せる");
    expect(saved()).toMatchObject({ sceneId: "onsen-autumn", solidSurfaces: false, terminalOpacity: 0.31 });
    expect(host.querySelector(".bg-sources")?.textContent).not.toContain("背景を再び見せる");
    const reset = button("背景を初期化");
    act(() => { reset.focus(); reset.click(); });
    expect(document.activeElement).toBe(button("単色"));
    expect(button("単色").getAttribute("aria-pressed")).toBe("true");
    expect(reset.disabled).toBe(true);
  });

  it("only explains downloads for results that need one, and keeps focus in search after clearing", () => {
    click("壁紙");
    const legend = () => host.querySelector(".bg-results")!.textContent!;
    expect(legend()).toContain("ダウンロード");
    const field = searchFor("雪山");
    expect(host.querySelectorAll("[data-wallpaper-id]")).toHaveLength(1);
    expect(legend()).not.toContain("ダウンロード");
    searchFor("検索結果なし");
    expect(legend()).toContain("該当する壁紙がありません");
    expect(legend()).not.toContain("ダウンロード");
    const clear = button("絞り込みを解除");
    act(() => { clear.focus(); clear.click(); });
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe("");
    expect(legend()).toContain("ダウンロード");
    expect(saved()).toEqual(initial);
    expect(downloadWallpaper).not.toHaveBeenCalled();
  });

  it("gives a Japanese reason for each failed download and keeps native details off the screen", () => {
    const errors = {
      jellyfish: "Could not reach the wallpaper pack: internal detail",
      leafy: "Could not save the wallpaper: internal detail",
      koi: "Downloaded wallpaper koi failed its checksum and was discarded",
      winter: "The wallpaper is larger than the download limit",
      pride: "内部の診断情報",
    };
    vi.mocked(useWallpaperCache).mockReturnValue({ ...EMPTY_WALLPAPER_CACHE, errors });
    click("壁紙");
    const alerts = [...host.querySelectorAll('[role="alert"]')];
    expect(alerts).toHaveLength(5);
    expect(alerts.every(row => row.querySelector("button")?.textContent === "再試行")).toBe(true);
    expect(host.textContent).toContain("接続");
    expect(host.textContent).toContain("空き容量");
    expect(host.textContent).toContain("画像の内容");
    expect(host.textContent).toContain("大きすぎる");
    expect(host.textContent).toContain("時間をおいて");
    expect(host.textContent).not.toMatch(/internal detail|checksum|内部の診断情報/);
    expect(saved()).toEqual(initial);
  });
});

describe("wallpaper selection races", () => {
  it("keeps the previous choice on failure and applies a successful retry explicitly", async () => {
    click("壁紙");
    expect(downloadWallpaper).not.toHaveBeenCalled();
    vi.mocked(downloadWallpaper).mockResolvedValueOnce("");
    await act(async () => { button("クラゲ").click(); });
    expect(saved()).toEqual(initial);
    vi.mocked(useWallpaperCache).mockReturnValue({ ...EMPTY_WALLPAPER_CACHE, errors: { jellyfish: "取得失敗" } });
    act(() => { root.render(<Panel />); });
    expect(host.querySelector("[role=alert]")?.textContent).toContain("取得失敗");
    vi.mocked(downloadWallpaper).mockResolvedValueOnce("jellyfish.webp");
    await act(async () => { button("再試行").click(); });
    expect(saved()).toMatchObject({ mode: "preset", presetId: "jellyfish", terminalOpacity: 0.31 });
  });

  it("keeps an unavailable preset opaque through loading and failure even after reloading settings", () => {
    const preset = { ...initial, mode: "preset", presetId: "jellyfish", surfacePolicy: "readable-v1" };
    for (const cache of [{ progress: { jellyfish: 54 } }, { errors: { jellyfish: "取得失敗" } }]) {
      vi.mocked(useWallpaperCache).mockReturnValue({ ...EMPTY_WALLPAPER_CACHE, ...cache });
      act(() => { current().hydrateSettings({ themeTweaks: JSON.parse(JSON.stringify({ background: preset })) }); });
      expect(host.querySelector(".bg-modes")).toBeNull();
      expect(host.textContent).toContain("壁紙を取得するまで単色で表示します。");
      const paint = readingPlan(current().theme, { ...preset, mode: "preset", sceneId: "summer-seaside", surfacePolicy: "readable-v1" }).paint;
      expect(saved()).toEqual({ ...paint, surfacePolicy: "direct-v2" });
      expect(downloadWallpaper).not.toHaveBeenCalled();
    }
  });

  it("ignores a late download after a cached choice, external reload or unmount", async () => {
    click("壁紙");
    const first = startDownload();
    click("雪山");
    await first();
    expect(saved().presetId).toBe("snowy");
    const second = startDownload();
    const snapshot = JSON.parse(JSON.stringify(current().themeTweaks));
    act(() => { current().hydrateSettings({ themeTweaks: snapshot }); });
    await second();
    expect(saved()).toEqual(snapshot.background);
    const third = startDownload();
    act(() => { root.render(null); });
    await third();
    expect(saved()).toEqual(snapshot.background);
  });

  it("does not revive a pre-trial request when cancel restores the same saved object", async () => {
    click("壁紙");
    const finish = startDownload();
    click("読みやすい設定を試す");
    click("キャンセル");
    await finish();
    expect(saved()).toEqual(initial);
  });

  it("blocks clearing during a trial and cannot apply its pending download after cancellation", async () => {
    click("読みやすい設定を試す");
    click("壁紙");
    expect(button("ダウンロード済みの壁紙を削除").disabled).toBe(true);
    const finish = startDownload();
    click("キャンセル");
    await finish();
    expect(saved()).toEqual(initial);
    expect(clearWallpaperCache).not.toHaveBeenCalled();
  });
});

it.each(["標準", "標準に戻す"])("adopts one stable standard from a legacy setting using %s", action => {
  expect(saved().surfacePolicy).toBeUndefined();
  const pick = () => act(() => {
    if (action === "標準") host.querySelector<HTMLInputElement>('.bg-modes input[value="frosted"]')!.click();
    else button(action).click();
  });
  pick();
  const first = saved();
  expect(host.querySelector(".bg-status")?.textContent).toBe("標準");
  expect(host.querySelector<HTMLInputElement>('.bg-modes input[value="frosted"]')?.checked).toBe(true);
  pick();
  expect(saved()).toEqual(first);
});

it("warns next to the sliders and restores the original appearance even after adoption", () => {
  const old = saved();
  expect(host.querySelector(".bg-surfaces")?.textContent).toContain("見え方");
  click("読みやすい設定を試す");
  act(() => current().setThemeBackground({ panelOpacity: 0.03 }));
  click("採用");
  expect(saved().surfacePolicy).toBe("direct-v2");
  click("元に戻す");
  expect(saved()).toEqual(old);
  expect(displayedBackground(current())).toEqual(old);
});
