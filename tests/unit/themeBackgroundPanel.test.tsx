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

// The list under the background row, and the buttons of one row's segmented control.
const openList = () => act(() => {
  [...host.querySelectorAll("button")].find(node => node.textContent?.startsWith("選ぶ"))!.click();
});
const source = (text: string) => act(() => {
  [...host.querySelectorAll<HTMLButtonElement>('[aria-label="背景の絵"] button')].find(node => node.textContent === text)!.click();
});
const pressedIn = (label: string) =>
  host.querySelector(`[aria-label="${label}"] button[aria-pressed="true"]`)?.textContent;
const toggleIn = (name: string) => host.querySelector<HTMLButtonElement>(`[role="switch"][aria-label="${name}"]`)!;
const resetBackground = () => act(() => { current().resetThemeBackground(); });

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
    openList();
    const controls = [...host.querySelectorAll<HTMLInputElement>(".bg-scene-adjust input[type=range]")];
    expect(controls.map(input => [input.min, input.max, input.value])).toEqual([["0", "100", "100"], ["-85", "85", "0"]]);
    const set = (field: HTMLInputElement, value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
      field.dispatchEvent(new Event("change", { bubbles: true }));
    });
    set(controls[0], "30");
    set(controls[1], "-25");
    expect(saved()).toMatchObject({ sceneOpacity: 0.3, sceneTone: -0.25, terminalOpacity: 0.31 });
    set(controls[1], "15");
    expect(saved()).toMatchObject({ sceneTone: 0.15 });
  });

  it("opts into the dashboard background independently, round-trips it and restores the opaque default", () => {
    const toggle = toggleIn("ダッシュボードにも出す");
    const checked = () => toggle.getAttribute("aria-checked") === "true";
    expect(checked()).toBe(false);
    const before = saved();
    act(() => toggle.click());
    expect(saved()).toEqual({ ...before, showOnDashboard: true });
    const stored = JSON.parse(JSON.stringify(current().themeTweaks));
    act(() => { current().hydrateSettings({ themeId: "hanabi", themeTweaks: stored }); });
    expect(checked()).toBe(true);
    act(() => toggle.click());
    expect(saved()).toEqual(before);
    act(() => { current().hydrateSettings({ themeTweaks: { background: { ...before, showOnDashboard: "true" } } }); });
    expect(checked()).toBe(false);
    act(() => toggle.click());
    resetBackground();
    expect(toggleIn("ダッシュボードにも出す").getAttribute("aria-checked")).toBe("false");
  });

  it("keeps a dashboard preview out of saved preferences until adoption", () => {
    click("試す");
    act(() => toggleIn("ダッシュボードにも出す").click());
    expect(displayedBackground(current()).showOnDashboard).toBe(true);
    expect(saved().showOnDashboard).toBeUndefined();
    click("キャンセル");
    expect(displayedBackground(current()).showOnDashboard).toBeUndefined();
  });

  function dragScene() {
    openList();
    const input = host.querySelector<HTMLInputElement>(".bg-scene-adjust input[type=range]")!;
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      set.call(input, "32");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(displayedBackground(current()).sceneOpacity).toBe(0.32);
    return () => act(() => {
      // A native change may still report the position at release.
      set.call(input, "32");
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }

  it("discards an unfinished scene adjustment on Escape, including its late release", () => {
    const before = saved();
    click("試す");
    const release = dragScene();
    expect(saved()).toBe(before);
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { document.dispatchEvent(escape); });
    expect(escape.defaultPrevented).toBe(true);
    expect(current().backgroundPreview).toBeNull();
    expect(current().dragPreview).toBeNull();
    expect(displayedBackground(current())).toBe(before);
    release();
    expect(saved()).toBe(before);
    expect(displayedBackground(current())).toBe(before);
    expect(current().dragPreview).toBeNull();
  });

  it("drops an unfinished drag when closing the list removes its slider", () => {
    const before = saved();
    const release = dragScene();
    openList();
    expect(host.querySelector(".bg-scene-adjust")).toBeNull();
    expect(current().dragPreview).toBeNull();
    expect(displayedBackground(current())).toBe(before);
    release();
    expect(saved()).toBe(before);
  });

  it("returns focus on Escape and leaves no draft after the panel closes", () => {
    const original = saved();
    expect(host.textContent).toContain("読みやすい濃さにする");
    click("試す");
    expect(document.activeElement).toBe(button("採用"));
    resetBackground();
    expect(displayedBackground(current()).mode).toBe("solid");
    expect(saved()).toBe(original);
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { document.dispatchEvent(escape); });
    expect(escape.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(button("試す"));
    expect(displayedBackground(current())).toBe(original);
    click("試す");
    source("動く景色");
    click("冬の夜空");
    act(() => { root.render(null); });
    expect(current().backgroundPreview).toBeNull();
    expect(displayedBackground(current())).toBe(original);
  });

  it("keeps a composing Escape local to the editor, then commits only the displayed choice", () => {
    click("試す");
    openList();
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
    expect([...host.querySelectorAll("button")].map(node => node.textContent)).not.toContain("試す");
    resetBackground();
    source("単色");
    expect(saved().backgroundCustomized).toBeUndefined();
    expect(saved().surfacePolicy).toBe("direct-v2");
  });

  it("moves through all eleven cards in display order with exactly one tab stop", () => {
    openList();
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

  it("marks the selected scene beside its name and brings hidden artwork back by hand", () => {
    act(() => { current().setThemeBackground({ solidSurfaces: true }); });
    openList();
    click("山あいの温泉街");
    const selected = host.querySelector('[data-scene-id][aria-pressed="true"]')!;
    expect(selected.querySelector(".bg-choice-name")?.textContent).toBe("山あいの温泉街");
    expect(selected.querySelector(".bg-choice-name .bg-check")).not.toBeNull();
    expect(pressedIn("文字の後ろの濃さ")).toBe("絵を隠す");
    expect(saved()).toMatchObject({ sceneId: "onsen-autumn", solidSurfaces: true });
    click("手動");
    expect(saved()).toMatchObject({ sceneId: "onsen-autumn", solidSurfaces: false, terminalOpacity: 0.31 });
    resetBackground();
    expect(pressedIn("背景の絵")).toBe("単色");
  });

  it("returns to the painted scene when closing the wallpaper list without a choice", () => {
    source("壁紙");
    expect(pressedIn("背景の絵")).toBe("壁紙");
    openList();
    expect(host.querySelector(".bg-wallpapers")).toBeNull();
    expect(pressedIn("背景の絵")).toBe("動く景色");
    expect(displayedBackground(current())).toEqual(initial);
    expect(downloadWallpaper).not.toHaveBeenCalled();
    openList();
    expect(host.querySelector(".bg-scenes")).not.toBeNull();
  });

  it("shows the download percentage in the wallpaper badge", () => {
    vi.mocked(useWallpaperCache).mockReturnValue({ ...EMPTY_WALLPAPER_CACHE, progress: { jellyfish: 54 } });
    source("壁紙");
    expect(host.querySelector('[data-wallpaper-id="jellyfish"] .bg-badge')?.textContent).toBe("54%");
  });

  it("keeps the scene selected after closing a failed wallpaper download", async () => {
    source("壁紙");
    vi.mocked(downloadWallpaper).mockResolvedValueOnce("");
    await act(async () => { button("クラゲ").click(); });
    vi.mocked(useWallpaperCache).mockReturnValue({ ...EMPTY_WALLPAPER_CACHE, errors: { jellyfish: "Could not reach" } });
    act(() => { root.render(<Panel />); });
    expect(host.querySelector("[role=alert]")?.textContent).toContain("取得失敗");
    openList();
    expect(pressedIn("背景の絵")).toBe("動く景色");
    expect(displayedBackground(current())).toEqual(initial);
  });

  it("shows the failure reason and retry once under the saved wallpaper row, open or closed", () => {
    vi.mocked(useWallpaperCache).mockReturnValue({
      ...EMPTY_WALLPAPER_CACHE, errors: { jellyfish: "Could not reach the wallpaper pack: internal detail" },
    });
    act(() => { current().hydrateSettings({ themeTweaks: { background: { ...initial, mode: "preset", presetId: "jellyfish" } } }); });
    const before = saved();
    const row = host.querySelector('[aria-label="背景の絵"]')!.closest(".cmux-set-row")!;
    for (const [index, open] of [false, true, false].entries()) {
      if (index) openList();
      expect(Boolean(host.querySelector(".bg-wallpapers"))).toBe(open);
      const alerts = host.querySelectorAll("[role=alert]");
      expect(alerts).toHaveLength(1);
      expect(row.nextElementSibling).toBe(alerts[0]);
      expect(alerts[0].textContent).toContain("クラゲ（取得失敗）");
      expect(alerts[0].textContent).toContain("接続を確認");
      expect(host.textContent).not.toContain("internal detail");
      expect(host.textContent?.match(/取得失敗/g)).toHaveLength(1);
      expect(host.textContent?.match(/再試行/g)).toHaveLength(1);
    }
    click("再試行");
    expect(downloadWallpaper).toHaveBeenCalledWith("jellyfish");
    expect(saved()).toBe(before);
  });

  it("explains what clearing downloads removes and when the background becomes solid", () => {
    source("壁紙");
    click("雪山");
    const remove = button("消す");
    expect(remove.disabled).toBe(false);
    const notice = remove.closest(".cmux-set-row")!.nextElementSibling;
    expect(notice?.textContent).toContain("保存済みの全件を削除");
    expect(notice?.textContent).toContain("使用中の壁紙を削除すると単色に戻ります");
    expect(remove.getAttribute("aria-describedby")).toBe(notice?.id);
  });

  it("only explains downloads for results that need one, and keeps focus in search after clearing", () => {
    source("壁紙");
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
    source("壁紙");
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
    source("壁紙");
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
      expect(host.querySelector('[aria-label="文字の後ろの濃さ"]')!.closest(".cmux-set-row")!.classList.contains("is-off")).toBe(true);
      expect(host.textContent).toContain("壁紙を取得するまで単色で表示します。");
      const paint = readingPlan(current().theme, { ...preset, mode: "preset", sceneId: "summer-seaside", surfacePolicy: "readable-v1" }).paint;
      expect(saved()).toEqual({ ...paint, surfacePolicy: "direct-v2" });
      expect(downloadWallpaper).not.toHaveBeenCalled();
    }
  });

  it("ignores a late download after a cached choice, external reload or unmount", async () => {
    source("壁紙");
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
    source("壁紙");
    const finish = startDownload();
    click("試す");
    click("キャンセル");
    await finish();
    expect(saved()).toEqual(initial);
  });

  it("blocks clearing during a trial and cannot apply its pending download after cancellation", async () => {
    click("試す");
    source("壁紙");
    expect(button("消す").disabled).toBe(true);
    const finish = startDownload();
    click("キャンセル");
    await finish();
    expect(saved()).toEqual(initial);
    expect(clearWallpaperCache).not.toHaveBeenCalled();
  });
});

it("adopts one stable standard from a legacy setting", () => {
  expect(saved().surfacePolicy).toBeUndefined();
  click("標準");
  const first = saved();
  expect(pressedIn("文字の後ろの濃さ")).toBe("標準");
  click("標準");
  expect(saved()).toEqual(first);
});

it("warns next to the sliders and restores the original appearance even after adoption", () => {
  const old = saved();
  expect(host.querySelector(".bg-surfaces")?.textContent).toContain("見え方");
  click("試す");
  act(() => current().setThemeBackground({ panelOpacity: 0.03 }));
  click("採用");
  expect(saved().surfacePolicy).toBe("direct-v2");
  click("元に戻す");
  expect(saved()).toEqual(old);
  expect(displayedBackground(current())).toEqual(old);
});
