// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { conversationTextSize, buildThemeVars } from "../../src/components/layout/themeVars";
import { AppearanceTab } from "../../src/components/settings/tabs/AppearanceTab";
import { RECOMMENDED_THEMES, THEMES } from "../../src/components/theme/themeDefinitions";
import { DEFAULT_THEME_BACKGROUND, READABLE_THEME_BACKGROUND } from "../../src/lib/themeBackgrounds";
import { useWallpaperCache, EMPTY_WALLPAPER_CACHE } from "../../src/lib/wallpaperCache";
import { useSettingsStore } from "../../src/stores/settingsStore";
import {
  DEFAULT_TERMINAL_FONT_FAMILY, displayedBackground, normalizeFontSize, normalizeUiFontScale, useThemeStore,
} from "../../src/stores/themeStore";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("../../src/lib/wallpaperCache", async importOriginal => ({
  ...await importOriginal<typeof import("../../src/lib/wallpaperCache")>(),
  useWallpaperCache: vi.fn(),
  refreshWallpaperCache: vi.fn(),
}));

const store = useThemeStore.getState;
let host: HTMLDivElement;
let root: Root;

function mount(themeSettings: Parameters<ReturnType<typeof store>["hydrateSettings"]>[0] = {}) {
  store().hydrateSettings({ themeId: "kyokuya", ...themeSettings });
  act(() => { root.render(<AppearanceTab />); });
}

const all = <T extends Element = HTMLButtonElement>(selector: string) => [...host.querySelectorAll<T>(selector)];
const group = (label: string) => host.querySelector<HTMLElement>(`[role="group"][aria-label="${label}"]`)!;
const choices = (label: string) => [...group(label).querySelectorAll("button")].map(button => button.textContent);
const pressed = (label: string) => group(label).querySelector('button[aria-pressed="true"]')?.textContent ?? null;
const slider = (label: string) => host.querySelector<HTMLInputElement>(`input[type="range"][aria-label="${label}"]`)!;
const row = (name: string) => all<HTMLElement>(".cmux-set-row")
  .find(element => element.querySelector(".cmux-set-name")?.textContent === name);

function button(text: string, within: ParentNode = host) {
  const found = [...within.querySelectorAll("button")].find(element => element.textContent === text);
  if (!found) throw new Error(`no button "${text}"`);
  return found;
}
const click = (element: HTMLElement) => act(() => { element.click(); });
const choose = (label: string, text: string) => click(button(text, group(label)));
const openRow = (name: string) => click(row(name)!.querySelector<HTMLButtonElement>(".cmux-set-opener")!);

function fire(input: HTMLInputElement, type: "input" | "change", value?: string) {
  act(() => {
    if (value !== undefined) Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event(type, { bubbles: true }));
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("__TAURI_INTERNALS__", { convertFileSrc: (path: string) => path });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.mocked(useWallpaperCache).mockReturnValue({ ...EMPTY_WALLPAPER_CACHE, status: "ready", paths: { snowy: "snowy.webp" } });
  useSettingsStore.setState({ appearanceAdvancedOpen: false, terminalRenderer: "auto" });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => { root.unmount(); });
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the appearance screen keeps every operation it had", () => {
  it("shows four frames and only the current theme, font and picture until a list is opened", () => {
    mount({ themeTweaks: { background: { ...DEFAULT_THEME_BACKGROUND, mode: "scene" } } });
    expect(all(".cmux-set-card")).toHaveLength(4);
    expect(all(".cmux-set-heading").map(element => element.textContent)).toEqual(["文字サイズ", "背景"]);
    expect(host.querySelector(".cmux-set-fold")?.getAttribute("aria-expanded")).toBe("false");
    expect(row("テーマ")?.querySelector(".cmux-set-opener")?.textContent).toContain("極夜");
    expect(row("フォント")?.querySelector(".cmux-set-opener")?.textContent).toContain("UDEV Gothic");
    expect(all('[role="radio"]')).toHaveLength(0);
    expect(all(".cmux-pick")).toHaveLength(0);
  });

  it("theme: the recommended three and every theme", () => {
    mount();
    openRow("テーマ");
    expect(all('[role="radio"], [role="radiogroup"], input[type="radio"]')).toHaveLength(0);
    const cards = all(".cmux-pick[aria-pressed]");
    const names = cards.map(card => card.textContent);
    expect(names.slice(0, 3)).toEqual(RECOMMENDED_THEMES.map(entry => THEMES.find(theme => theme.id === entry.id)!.name));
    expect(names.sort()).toEqual(THEMES.map(theme => theme.name).sort());
    click(cards[0]);
    expect(store().themeId).toBe(RECOMMENDED_THEMES[0].id);
    expect(all('.cmux-pick[aria-pressed="true"]')).toEqual([cards[0]]);
    act(() => {
      cards[0].focus();
      cards[0].dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    });
    expect(document.activeElement).toBe(cards.at(-1));
    expect(all('.cmux-pick[aria-pressed="true"]')).toEqual([cards.at(-1)]);
    expect(THEMES.find(theme => theme.id === store().themeId)!.name).toBe(cards.at(-1)!.textContent);
  });

  it("labels the font picker for terminal text only", () => {
    mount();
    expect(row("フォント")?.querySelector(".cmux-set-note")?.textContent).toBe("端末");
  });

  it("font: every preset in its own face; choosing one also sets its line height", () => {
    mount();
    openRow("フォント");
    const fonts = all(".cmux-pick");
    expect(fonts).toHaveLength(10);
    expect(fonts.every(card => card.style.fontFamily !== "")).toBe(true);
    expect(fonts.every(card => card.textContent?.includes("0Oo 1lI あア亜 ├─┤"))).toBe(true);
    click(fonts.find(card => card.textContent?.startsWith("HackGen"))!);
    expect(store().fontFamily).toContain("HackGen");
    expect(store().lineHeight).toBe(1.4);
    expect(slider("端末の行間").style.getPropertyValue("--initial")).toBe(String((1.4 - 1) / (1.8 - 1)));
  });

  it("screen font: automatic, the system's, or the terminal's", () => {
    mount();
    expect(choices("画面の書体")).toEqual(["自動", "PC の標準", "端末と同じ"]);
    expect(pressed("画面の書体")).toBe("自動");
    choose("画面の書体", "PC の標準");
    expect(store().uiFontSource).toBe("system");
    choose("画面の書体", "端末と同じ");
    expect(store().uiFontSource).toBe("terminal");
    choose("画面の書体", "自動");
    expect(store().uiFontSource).toBeNull();
  });

  it("sizes: bulk buttons, four sliders and the spacing", () => {
    mount();
    expect(choices("まとめて変える")).toEqual(["小", "中", "大"]);
    expect(choices("余白")).toEqual(["つめる", "標準", "ゆったり"]);
    expect(["端末", "端末の行間", "会話", "メニューとボタン"]
      .map(label => [slider(label).min, slider(label).max, slider(label).step]))
      .toEqual([["8", "24", "1"], ["1", "1.8", "0.05"], ["10", "24", "1"], ["70", "150", "5"]]);
    choose("余白", "ゆったり");
    expect(store().uiDensity).toBe("relaxed");
  });

  it("background: the picture, its own adjustments and the switches", () => {
    mount({ themeTweaks: { background: { ...DEFAULT_THEME_BACKGROUND, mode: "scene" } } });
    expect(choices("背景の絵")).toEqual(["単色", "壁紙", "動く景色"]);
    expect(pressed("背景の絵")).toBe("動く景色");
    openRow("背景の絵");
    expect(all("[data-scene-id]").length).toBeGreaterThan(0);
    expect(slider("景色の濃さ")).not.toBeNull();
    expect(slider("明るさ")).not.toBeNull();
    expect(all('[role="radio"], [role="radiogroup"], input[type="radio"]')).toHaveLength(0);
    const fireworks = row("作業が終わったら花火を上げる");
    expect(fireworks).toBeDefined();
    const toggle = fireworks!.querySelector<HTMLButtonElement>('[role="switch"]');
    expect(toggle).not.toBeNull();
    expect(toggle!.getAttribute("aria-checked")).toBe("true");
    click(toggle!);
    expect(store().themeTweaks.background.completionFireworks).toBe(false);
    expect(toggle!.getAttribute("aria-checked")).toBe("false");
    click(row("ダッシュボードにも出す")!.querySelector<HTMLButtonElement>('[role="switch"]')!);
    expect(store().themeTweaks.background.showOnDashboard).toBe(true);

    choose("背景の絵", "壁紙");
    expect(choices("壁紙の明るさ")).toEqual(["すべて", "暗め", "中間", "明るめ"]);
    expect(host.querySelector('input[type="search"]')).not.toBeNull();
    expect(button("自分の画像を選ぶ")).toBeDefined();
    click(button("場所を入力する"));
    // On a Mac the Enter that accepts a conversion comes after its end, marked only by the key code.
    const accept = new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true, cancelable: true });
    act(() => { host.querySelector('input[aria-label="画像ファイルの場所"]')!.dispatchEvent(accept); });
    expect(accept.defaultPrevented).toBe(false);
    expect(button("適用")).toBeDefined();
    expect(row("取り込んだ壁紙")?.textContent).toContain("1 枚・");
    expect(button("消す")).toBeDefined();
    click(host.querySelector<HTMLButtonElement>('[data-wallpaper-id="snowy"]')!);
  });

  it("background: a wallpaper on disk brings its three adjustments", () => {
    mount({ themeTweaks: { background: { ...DEFAULT_THEME_BACKGROUND, mode: "preset", presetId: "snowy" } } });
    openRow("背景の絵");
    expect([slider("絵の濃さ").max, slider("ぼかし").max, slider("明るさ").min]).toEqual(["100", "32", "-85"]);
    expect(button("壁紙の調整だけ戻す")).toBeDefined();
  });

  it("behind the text: hide, standard, clear or by hand", () => {
    mount({ themeTweaks: { background: { ...READABLE_THEME_BACKGROUND, mode: "scene" } } });
    expect(choices("文字の後ろの濃さ")).toEqual(["絵を隠す", "標準", "透かす", "手動"]);
    expect(slider("端末の行間")).not.toBeNull();
    expect(slider("会話とパネル")).toBeNull();
    choose("文字の後ろの濃さ", "手動");
    expect(slider("会話とパネル")).not.toBeNull();
    choose("文字の後ろの濃さ", "絵を隠す");
    expect(store().themeTweaks.background.solidSurfaces).toBe(true);
    choose("文字の後ろの濃さ", "手動");
    expect(store().themeTweaks.background.solidSurfaces).toBe(false);
  });

  it("a plain colour has nothing behind the text or on the dashboard", () => {
    mount({ themeTweaks: { background: { ...DEFAULT_THEME_BACKGROUND, mode: "solid" } } });
    expect(row("文字の後ろの濃さ")?.classList.contains("is-off")).toBe(true);
    expect(row("ダッシュボードにも出す")?.classList.contains("is-off")).toBe(true);
    expect(row("作業が終わったら花火を上げる")).toBeUndefined();
  });

  it("the readable trial is offered to older settings and dropped when the screen closes", () => {
    mount({ themeTweaks: { background: { ...DEFAULT_THEME_BACKGROUND, mode: "scene" } } });
    click(button("試す"));
    expect(button("採用")).toBeDefined();
    expect(button("キャンセル")).toBeDefined();
    expect(store().backgroundPreview).not.toBeNull();
    act(() => { root.render(null); });
    expect(store().backgroundPreview).toBeNull();
  });

  it("fine tuning: renderer, colours one at a time, and the two resets", () => {
    mount();
    const fold = button("細かい調整▼");
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    click(fold);
    expect(fold.getAttribute("aria-controls")).toBe("appearance-advanced");
    expect(useSettingsStore.getState().appearanceAdvancedOpen).toBe(true);
    expect(choices("端末の描き方")).toEqual(["自動", "標準", "GPU"]);
    choose("端末の描き方", "GPU");
    expect(useSettingsStore.getState().terminalRenderer).toBe("webgl");
    openRow("色を 1 つずつ変える");
    expect(choices("色の組")).toEqual(["暗い組", "明るい組"]);
    expect(all("[data-tweak-preset]")).toHaveLength(12);
    expect(all<HTMLInputElement>('input[type="color"]')).toHaveLength(12);
    const more = button("残りの 21 色▼");
    click(more);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById(more.getAttribute("aria-controls")!)?.querySelectorAll('input[type="color"]')).toHaveLength(21);
    expect(all<HTMLInputElement>('input[type="color"]')).toHaveLength(33);
    const accent = host.querySelector<HTMLInputElement>('input[aria-label="アクセントを変更"]')!;
    fire(accent, "input", "#ff5500");
    expect(store().themeTweaks.colors["chrome.accent"]).toBe("#ff5500");
    click(host.querySelector<HTMLButtonElement>('[aria-label="アクセントを戻す"]')!);
    expect(store().themeTweaks.colors["chrome.accent"]).toBeUndefined();
    act(() => store().setThemeTweakColor("chrome.accent", "#ff5500"));
    act(() => store().setThemeBackground({ mode: "scene" }));
    click(button("背景だけ"));
    expect(store().themeTweaks.background.mode).toBe("solid");
    expect(store().themeTweaks.colors["chrome.accent"]).toBe("#ff5500");
    click(button("色と背景"));
    expect(store().themeTweaks.colors).toEqual({});
  });
});

describe("text sizes", () => {
  const sizes = () => {
    const { fontSize, chatFontSize, uiFontScale, uiDensity } = store();
    return [fontSize, chatFontSize, uiFontScale, uiDensity];
  };

  it.each([
    ["小", [12, 13, 0.95, "compact"]],
    ["中", [14, 14, 1, "standard"]],
    ["大", [16, 18, 1.15, "relaxed"]],
  ])("%s sets all of its values and stays pressed", (label, expected) => {
    mount({ fontSize: 20 });
    expect(pressed("まとめて変える")).toBeNull();
    choose("まとめて変える", label);
    expect(sizes()).toEqual(expected);
    expect(pressed("まとめて変える")).toBe(label);
  });

  it.each([
    ["小", { fontSize: 12, uiFontScale: 0.95, uiDensity: "compact" }],
    ["中", { fontSize: 14, uiFontScale: 1, uiDensity: "standard" }],
    ["大", { fontSize: 16, uiFontScale: 1.15, uiDensity: "relaxed" }],
  ])("settings saved as %s before there was a conversation size still show it", (label, settings) => {
    mount(settings);
    expect(pressed("まとめて変える")).toBe(label);
    expect(store().chatFontSize).toBeNull();
  });

  it("reaches 8px and 70%, and keeps older values", () => {
    expect(normalizeFontSize(8)).toBe(8);
    expect(normalizeFontSize(7)).toBe(8);
    expect(normalizeUiFontScale(0.7)).toBe(0.7);
    expect(normalizeUiFontScale(0.1)).toBe(0.7);
    mount({ fontSize: 10, uiFontScale: 0.9 });
    expect([store().fontSize, store().uiFontScale, store().chatFontSize]).toEqual([10, 0.9, null]);
  });

  it("keeps the default conversation size in the slider range without saving a body size", () => {
    mount({ uiFontScale: 1.5, uiDensity: "relaxed" });
    const chat = slider("会話");
    expect(chat.value).toBe("24");
    expect(chat.getAttribute("aria-valuetext")).toBe("24 px");
    expect(chat.closest(".cmux-set-slide")!.querySelector("output")!.textContent).toBe("24 px");
    expect(store().chatFontSize).toBeNull();
    expect(conversationTextSize(null, "compact", 0.7)).toBe(10);
    expect(conversationTextSize(18, "relaxed", 1.5)).toBe(18);
  });

  it("returns just the menu and button scale to 100%", () => {
    mount({ fontSize: 17, chatFontSize: 20, lineHeight: 1.5, uiFontScale: 1.35, uiDensity: "compact" });
    const reset = button("100% に戻す");
    expect(reset.getAttribute("aria-label")).toBe("メニューとボタンを 100% に戻す");
    click(reset);
    expect(sizes()).toEqual([17, 20, 1, "compact"]);
    expect(store().lineHeight).toBe(1.5);
    expect(store().dragPreview).toBeNull();
    expect(slider("メニューとボタン").value).toBe("100");
    // Nothing to return to, so the button is not offered.
    expect(reset.isConnected).toBe(false);
  });

  it("changes one value per slider", () => {
    mount();
    const before = sizes();
    fire(slider("メニューとボタン"), "input", "110");
    fire(slider("メニューとボタン"), "change");
    expect(sizes()).toEqual([before[0], null, 1.1, "standard"]);
    fire(slider("端末"), "input", "18");
    fire(slider("端末"), "change");
    expect(sizes()).toEqual([18, null, 1.1, "standard"]);
    fire(slider("会話"), "input", "17");
    fire(slider("会話"), "change");
    expect(sizes()).toEqual([18, 17, 1.1, "standard"]);
  });

  it("draws conversations at the number the slider shows before a size is chosen", () => {
    const vars = (chatFontSize: number | null) => buildThemeVars({
      theme: THEMES[0], background: DEFAULT_THEME_BACKGROUND, uiDensity: "standard",
      fontFamily: DEFAULT_TERMINAL_FONT_FAMILY, fontSize: 10, lineHeight: 1.35, uiFontScale: 0.9, chatFontSize,
    }) as Record<string, string>;
    mount();
    act(() => { useThemeStore.setState({ fontSize: 10, uiFontScale: 0.9, uiDensity: "compact", chatFontSize: null }); });
    expect(slider("会話").value).toBe("13");
    expect(slider("会話").closest(".cmux-set-slide")?.textContent).toContain("13 px");
    expect(vars(null)["--cmux-chat-text-size"]).toBe("13px");
    expect(buildThemeVars({
      ...store(), background: DEFAULT_THEME_BACKGROUND,
    }) as Record<string, string>).toMatchObject({ "--cmux-chat-text-size": "13px" });
    expect(vars(18)["--cmux-chat-text-size"]).toBe("18px");
    expect(conversationTextSize(null, "standard", 1)).toBe(14);
    const css = (path: string) => readFileSync(path, "utf8").replace(/\r\n/g, "\n");
    expect(css("src/global.css")).toContain("--cmux-chat-text-size: initial;");
    const conversation = css("src/components/dashboard/Conversation.css");
    expect(conversation).toContain(".cmux-conversation {\n  --cmux-read-font-size: var(--cmux-chat-text-size, calc(var(--cmux-font-size-md) * 1.1));");
    expect(conversation).toMatch(/\.cmux-conversation \.cmux-archive-log,\s*\.cmux-conversation \.cmux-dashboard-chat\s*\{[^}]*font-size: var\(--cmux-read-font-size\);/);
    expect(conversation).toMatch(/\.cmux-conversation \.cmux-dashboard-msg\s*\{[^}]*font-size: var\(--cmux-read-font-size\);/);
    const tab = css("src/components/terminal/AgentTabConversation.css");
    expect(tab).not.toContain("--cmux-read-font-size:");
    expect(tab).not.toContain("font-size: var(--cmux-dash-font-size)");
    expect(css("src/components/terminal/TrialConversation.css"))
      .toContain("font-size: var(--cmux-chat-text-size, calc(var(--cmux-font-size-md) * 14 / 13));");
  });
});

describe("a slider being dragged", () => {
  it.each([
    ["端末", "18", "fontSize", 14, 18],
    ["端末の行間", "1.6", "lineHeight", 1.35, 1.6],
    ["会話", "20", "chatFontSize", null, 20],
    ["メニューとボタン", "120", "uiFontScale", 1, 1.2],
  ] as const)("%s previews while dragged and saves on release", (label, input, key, before, after) => {
    mount({ lineHeight: 1.35 });
    fire(slider(label), "input", input);
    expect(store()[key]).toBe(before);
    expect(store().dragPreview?.[key]).toBe(after);
    expect(slider(label).value).toBe(input);
    fire(slider(label), "change");
    expect(store()[key]).toBe(after);
    expect(store().dragPreview).toBeNull();
  });

  it("applies the step buttons at once", () => {
    mount();
    click(host.querySelector<HTMLButtonElement>('[aria-label="端末を大きく"]')!);
    expect(store().fontSize).toBe(15);
    expect(store().dragPreview).toBeNull();
  });

  it("previews a background slider without saving, and drops the preview with the screen", () => {
    mount({ themeTweaks: { background: { ...DEFAULT_THEME_BACKGROUND, mode: "scene" } } });
    openRow("背景の絵");
    const saved = store().themeTweaks;
    fire(slider("景色の濃さ"), "input", "40");
    expect(store().themeTweaks).toBe(saved);
    expect(displayedBackground(store()).sceneOpacity).toBe(0.4);
    fire(slider("景色の濃さ"), "change");
    expect(store().themeTweaks.background.sceneOpacity).toBe(0.4);
    fire(slider("景色の濃さ"), "input", "60");
    act(() => { root.render(null); });
    expect(store().dragPreview).toBeNull();
    expect(displayedBackground(store()).sceneOpacity).toBe(0.4);
  });
});
