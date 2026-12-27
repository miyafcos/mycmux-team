// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...await original<typeof import("@tauri-apps/api/core")>(), invoke,
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { aiFeatureSet } from "../../src/lib/aiFeature";
import { FeaturesTab } from "../../src/components/settings/tabs/FeaturesTab";
import { AGENT_DORMANT_MINUTES_STORAGE_KEY, readDormantMinutes, writeDormantMinutes } from "../../src/lib/agentDormancy";
import { useAiSettingsStore } from "../../src/stores/aiSettingsStore";
import { useJevSettingsStore } from "../../src/stores/jevSettingsStore";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { useUiStore } from "../../src/stores/uiStore";

let host: HTMLDivElement;
let root: Root;
let hasApiKey = false;
let installedCodexModels: { value: string; label: string; efforts: string[] }[] = [];
const previousAi = useAiSettingsStore.getState();
const previousSettings = useSettingsStore.getState();
const previousJev = useJevSettingsStore.getState();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  hasApiKey = false;
  installedCodexModels = [];
  invoke.mockImplementation(async (command: string) => {
    if (command === "get_app_settings") return { ailog_mirror_full_text_root: null };
    if (command === "codex_model_choices") return installedCodexModels;
    if (command === "get_jev_settings") {
      return { enabled: false, model: "typesafe/jev-1.13", hasApiKey, revision: "1" };
    }
    return undefined;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  useAiSettingsStore.setState(previousAi, true);
  useSettingsStore.setState(previousSettings, true);
  useJevSettingsStore.setState(previousJev, true);
  writeDormantMinutes(60);
  vi.unstubAllGlobals();
});

const render = () => act(async () => root.render(<FeaturesTab />));
const click = (element: HTMLElement) => act(async () => element.click());
const find = <T extends HTMLElement = HTMLButtonElement>(selector: string, within: ParentNode = host) => {
  const element = within.querySelector<T>(selector);
  expect(element, selector).not.toBeNull();
  return element!;
};
const row = (name: string) => {
  const found = [...host.querySelectorAll<HTMLElement>(".cmux-set-row")]
    .find((item) => item.querySelector(".cmux-set-name")?.textContent === name);
  expect(found, name).toBeDefined();
  return found!;
};
const button = (text: string, within: ParentNode = host) => {
  const found = [...within.querySelectorAll("button")].find((item) => item.textContent === text);
  expect(found, text).toBeDefined();
  return found!;
};
const switchOf = (name: string) => find(`[role="switch"][aria-label="${name}"]`);
const group = (label: string, within: ParentNode = host) => find<HTMLElement>(`[role="group"][aria-label="${label}"]`, within);
const pressed = (label: string, within: ParentNode = host) =>
  group(label, within).querySelector('[aria-pressed="true"]')?.textContent ?? null;
const feature = (id: string) => find<HTMLElement>(`[data-ai-feature="${id}"]`);
const openFeature = (name: string) => click(find(`[aria-label="${name}: AI・モデル・エフォートを選ぶ"]`));

describe("作業の補助と自動化 — AI 連携", () => {
  it("shows the six features by name with a short note each", async () => {
    await render();
    expect(host.querySelector("h2")?.textContent).toBe("作業の補助と自動化");
    const names = [...host.querySelectorAll("[data-ai-feature]")]
      .map((item) => item.querySelector(".cmux-set-name")?.textContent);
    expect(names).toEqual(["返信案", "送る前のチェック", "会話の要約", "タブの名前", "タブ掃除の判定", "タブ再配置"]);
    for (const item of host.querySelectorAll("[data-ai-feature]")) {
      expect(item.querySelector(".cmux-set-note")?.textContent).toBeTruthy();
    }
    expect(host.querySelector('input[type="text"], textarea, select')).toBeNull();
  });

  it("dims the card and takes it out of reach while AI is off", async () => {
    useAiSettingsStore.setState({ aiEnabled: true });
    await render();
    const body = find<HTMLElement>(".cmux-set-body");
    expect(body.hasAttribute("inert")).toBe(false);
    await click(switchOf("AI 連携"));
    expect(useAiSettingsStore.getState().aiEnabled).toBe(false);
    expect(body.classList.contains("is-off")).toBe(true);
    expect(body.hasAttribute("inert")).toBe(true);
  });

  it("gives a feature its own set or puts it back on the shared one", async () => {
    useAiSettingsStore.setState({ aiEnabled: true, aiProvider: "codex", aiModel: "gpt-6.3-astra", aiModelFamily: "astra", aiFeatureSets: {} });
    await render();
    await openFeature("会話の要約");
    const detail = find<HTMLElement>("#cmux-ai-feature-session_summary");
    expect(detail.textContent).toContain("AI に送る物: 会話の抜粋 (12,000 文字まで)");
    expect(button("上と同じ", group("上と同じ", detail)).getAttribute("aria-pressed")).toBe("true");
    await click(button("Claude Code", group("使う AI", detail)));
    expect(useAiSettingsStore.getState().aiFeatureSets.session_summary).toMatchObject({ provider: "claude-code", model: "haiku" });
    expect(useAiSettingsStore.getState().aiProvider).toBe("codex");
    await click(button("上と同じ", group("上と同じ", detail)));
    expect(useAiSettingsStore.getState().aiFeatureSets.session_summary).toBeUndefined();
  });

  it.each([
    ["返信案", "頼んだ文 (古い順に 400 字まで)・会話の最後の部分・タブの名前・作業フォルダのパス・セッション ID"],
    ["会話の要約", "会話の抜粋 (12,000 文字まで)・会話の題名・セッション ID・何度も直したファイルのパス・失敗の後に打ち直したコマンドの名前・ツールごとの使用回数と失敗の回数・トークン数・費用・やり取りの回数・会話を圧縮した回数・かかった時間"],
    ["タブ掃除の判定", "タブごとの画面の最後の 8 行・タブの名前・作業フォルダのパス・タブの ID"],
    ["タブ再配置", "会話の題名 (無ければ、依頼の Markdown の見出しか名前)・タブの名前・作業フォルダのパス (ホームの部分は「~」に替える)・タブの案件・登録してある案件と開発の名前の一覧"],
  ])("names the paths and IDs that 「%s」 sends", async (name, sent) => {
    useAiSettingsStore.setState({ aiEnabled: true });
    await render();
    await openFeature(name);
    expect(find(".cmux-set-info").textContent).toBe("AI に送る物: " + sent);
  });

  it("starts 「タブの名前」 on, and shows what it sends when opened", async () => {
    useAiSettingsStore.getState().hydrateAiSettings({ aiEnabled: true, persistedAutoPaneNamingEnabled: true });
    await render();
    expect(switchOf("タブの名前").getAttribute("aria-checked")).toBe("true");
    await openFeature("タブの名前");
    const detail = find<HTMLElement>("#cmux-ai-feature-tab_naming");
    expect(find(".cmux-set-info", detail).textContent).toBe(
      "AI に送る物: 頼んだ文 (最初の 400 字と、最近の 3 つ)・最初の文に絶対パスで書いた Markdown の最初の 300 字・会話の題名・いまの名前と起動時の名前・作業フォルダの名前・使われている案件・ほかのタブの名前");
    await click(button("Claude Code", group("使う AI", detail)));
    await click(button("Sonnet", group("モデル", detail)));
    await click(button("high", group("エフォート", detail)));
    expect(pressed("モデル", detail)).toBe("Sonnet");
    expect(pressed("エフォート", detail)).toBe("high");
    expect(useAiSettingsStore.getState().aiFeatureSets.tab_naming).toEqual({
      provider: "claude-code", family: "sonnet", model: "sonnet", effort: "high",
    });
    await click(switchOf("タブの名前"));
    expect(useAiSettingsStore.getState().tabNamingAiEnabled).toBe(false);
  });

  it("switches off only the part of a feature that runs by itself", async () => {
    useSettingsStore.setState({ replyDraftSuggestionsEnabled: true });
    useAiSettingsStore.setState({ aiEnabled: true, ailogAutoSummaryEnabled: null });
    await render();
    expect(switchOf("会話の要約").getAttribute("aria-checked")).toBe("false");
    await click(switchOf("返信案"));
    expect(useSettingsStore.getState().replyDraftSuggestionsEnabled).toBe(false);
    await click(switchOf("会話の要約"));
    expect(useAiSettingsStore.getState().ailogAutoSummaryEnabled).toBe(true);
    expect(useAiSettingsStore.getState().aiEnabled).toBe(true);
    for (const id of ["tab_sweep", "tab_rearrange"]) expect(feature(id).querySelector('[role="switch"]')).toBeNull();
  });

  it("lists a saved model outside the families fifth and blocks efforts a model does not take", async () => {
    installedCodexModels = [
      { value: "gpt-6.2-sol", label: "gpt-6.2-sol", efforts: ["low", "medium", "high", "xhigh", "max"] },
      { value: "gpt-6.1-sol", label: "gpt-6.1-sol", efforts: ["low", "medium"] },
    ];
    useAiSettingsStore.setState({
      aiEnabled: true, aiProvider: "codex", aiModel: "gpt-6.1-sol", aiModelFamily: null, aiEffort: "low",
    });
    await render();
    const spec = find<HTMLElement>(".cmux-set-body > .cmux-set-spec");
    const models = [...group("モデル", spec).querySelectorAll("button")];
    expect(models).toHaveLength(5);
    expect(pressed("モデル", spec)).toBe("gpt-6.1-sol");
    expect(button("max", spec).disabled).toBe(true);
    expect(button("medium", spec).disabled).toBe(false);
  });

  it("disables every effort when the newest family model takes only an unknown level", async () => {
    installedCodexModels = [{ value: "gpt-7-astra", label: "Astra", efforts: ["ultra"] }];
    useAiSettingsStore.setState({
      aiEnabled: true, aiProvider: "codex", aiModel: "gpt-6.3-astra", aiModelFamily: "astra", aiEffort: "low",
    });
    await render();
    const spec = find<HTMLElement>(".cmux-set-body > .cmux-set-spec");
    expect(pressed("モデル", spec)).toBe("Astra 7");
    const levels = [...group("エフォート", spec).querySelectorAll("button")];
    expect(levels).toHaveLength(5);
    expect(levels.every((level) => level.disabled)).toBe(true);
    await click(button("Sol 6.2", spec));
    expect(levels.every((level) => !level.disabled)).toBe(true);
  });

  it.each(["shared", "feature"])("runs the %s choice with a supported effort after changing model and service", async (scope) => {
    installedCodexModels = [
      { value: "gpt-6-luna", label: "Luna", efforts: ["low", "max"] },
      { value: "gpt-6.2-sol", label: "Sol", efforts: ["low", "medium"] },
      { value: "gpt-6.3-astra", label: "Astra", efforts: ["medium"] },
    ];
    useAiSettingsStore.setState({
      aiEnabled: true, aiProvider: "codex", aiModel: "gpt-6-luna", aiModelFamily: "luna", aiEffort: "low", aiFeatureSets: {},
    });
    await render();
    if (scope === "feature") await openFeature("返信案");
    const picker = find<HTMLElement>(scope === "shared" ? ".cmux-set-body > .cmux-set-spec" : "#cmux-ai-feature-reply_draft");
    const savedEffort = () => {
      const state = useAiSettingsStore.getState();
      return scope === "shared" ? state.aiEffort : state.aiFeatureSets.reply_draft?.effort;
    };
    await click(button("max", picker));
    expect(aiFeatureSet("reply_draft")?.effort).toBe("max");
    await click(button("Sol 6.2", picker));
    expect(aiFeatureSet("reply_draft")).toMatchObject({ model: "gpt-6.2-sol", effort: "low" });
    expect(savedEffort()).toBe("low");
    expect(button("max", picker).disabled).toBe(true);
    expect(pressed("エフォート", picker)).toBe("low");
    await click(button("Claude Code", picker));
    await click(button("max", picker));
    await click(button("Codex", picker));
    expect(aiFeatureSet("reply_draft")).toMatchObject({ provider: "codex", model: "gpt-6.3-astra", effort: "medium" });
    expect(savedEffort()).toBe("medium");
    expect(pressed("エフォート", picker)).toBe("medium");
    await click(button("Sol 6.2", picker));
    expect(aiFeatureSet("reply_draft")?.effort).toBe("medium");
    if (scope === "feature") expect(aiFeatureSet("tab_naming")?.effort).toBe("low");
  });

  it("offers to turn the composer on when the check before sending cannot run", async () => {
    useAiSettingsStore.setState({ aiEnabled: true });
    useSettingsStore.setState({ presendReadingEnabled: true, paneComposerEnabled: false, presendReadingProvider: "claude" });
    await render();
    await click(button("入力欄をオンにする", feature("presend")));
    expect(useSettingsStore.getState().paneComposerEnabled).toBe(true);
    expect(useSettingsStore.getState().presendReadingProvider).toBe("claude");
    expect(feature("presend").textContent).not.toContain("入力欄をオンにする");
  });

  it("keeps the note that Codex can read files with the check before sending", async () => {
    useAiSettingsStore.setState({ aiEnabled: true, aiProvider: "codex", aiFeatureSets: {} });
    await render();
    await openFeature("送る前のチェック");
    expect(feature("presend").textContent).toContain("この PC のファイルを読める状態で動きます");
  });

  it("sends the reader to the key field while no Jev key is saved", async () => {
    useAiSettingsStore.setState({ aiEnabled: true });
    useJevSettingsStore.setState({ loaded: false, hasApiKey: false });
    await render();
    await openFeature("タブ再配置");
    await click(button("API キーを追加"));
    expect(useUiStore.getState()).toMatchObject({ requestedSettingsTab: "usage", requestedJevApiKey: true });
  });

  it("shows the Jev switch once a key is saved", async () => {
    hasApiKey = true;
    useAiSettingsStore.setState({ aiEnabled: true });
    useJevSettingsStore.setState({ loaded: false });
    await render();
    await openFeature("タブ再配置");
    expect(switchOf("Jev も使う").getAttribute("aria-checked")).toBe("false");
    expect(host.textContent).not.toContain("API キーを追加");
  });
});

describe("作業の補助と自動化 — 自動化", () => {
  it("is on only when a notice would really appear, and turning it on makes one appear", async () => {
    useSettingsStore.setState({ dispatchWatchdogEnabled: true, dispatchWatchdogNotify: true, notificationsEnabled: false });
    await render();
    expect(switchOf("右下のお知らせ").getAttribute("aria-checked")).toBe("false");
    expect(row("右下のお知らせ").textContent).toContain("回答待ち・検査の不合格・送り忘れ");
    await click(switchOf("右下のお知らせ"));
    expect(useSettingsStore.getState()).toMatchObject({
      dispatchWatchdogEnabled: true, dispatchWatchdogNotify: true, notificationsEnabled: true,
    });
    await click(button("30 分", group("調べる間隔")));
    expect(useSettingsStore.getState()).toMatchObject({ dispatchWatchdogIntervalMinutes: 30, dispatchStallMinutes: 90 });
  });

  it("leaves an interval outside the choices until one is pressed", async () => {
    useSettingsStore.setState({
      dispatchWatchdogEnabled: true, dispatchWatchdogNotify: true, notificationsEnabled: true,
      dispatchWatchdogIntervalMinutes: 7, dispatchStallMinutes: 49,
    });
    await render();
    expect(pressed("調べる間隔")).toBeNull();
    expect(useSettingsStore.getState()).toMatchObject({ dispatchWatchdogIntervalMinutes: 7, dispatchStallMinutes: 49 });
  });

  it.each([[false, true], [true, false], [false, false], [true, true]])(
    "keeps both naming switches (%s, %s) until the automation row is pressed", async (pane, workspace) => {
      const before = { autoPaneNamingEnabled: pane, autoWorkspaceNamingEnabled: workspace };
      useSettingsStore.setState(before);
      useAiSettingsStore.setState({ aiEnabled: true, tabNamingAiEnabled: true });
      await render();
      const naming = switchOf("タブの名前を自動で付ける");
      const enabled = pane || workspace;
      expect(naming.getAttribute("aria-checked")).toBe(String(enabled));
      expect(useSettingsStore.getState()).toMatchObject(before);
      await click(switchOf("タブの名前"));
      expect(useAiSettingsStore.getState().tabNamingAiEnabled).toBe(false);
      expect(useSettingsStore.getState()).toMatchObject(before);
      expect(naming.getAttribute("aria-checked")).toBe(String(enabled));
      await click(naming);
      expect(useSettingsStore.getState()).toMatchObject({
        autoPaneNamingEnabled: !enabled, autoWorkspaceNamingEnabled: !enabled,
      });
      expect(button("今のタブに付け直す").disabled).toBe(enabled);
      expect(useAiSettingsStore.getState().tabNamingAiEnabled).toBe(false);
    },
  );

  it("stops the memory row while idle conversations are never stopped", async () => {
    await render();
    expect(row("メモリ不足のとき").hasAttribute("inert")).toBe(false);
    await click(button("しない", group("使っていない会話を止める")));
    expect(readDormantMinutes()).toBe(0);
    expect(row("メモリ不足のとき").textContent).toContain("使っていない会話を早めに止める");
    expect(row("メモリ不足のとき").hasAttribute("inert")).toBe(true);
    expect(row("メモリ不足のとき").classList.contains("is-off")).toBe(true);
  });

  it("updates both open screens on local changes and changes from another window", async () => {
    writeDormantMinutes(60);
    await act(async () => root.render(<><FeaturesTab /><FeaturesTab /></>));
    const screens = [...host.querySelectorAll<HTMLElement>(".cmux-set-features")];
    expect(screens).toHaveLength(2);
    const rest = "使っていない会話を止める";
    const checkBoth = (value: string, off: boolean) => {
      for (const screen of screens) {
        expect(pressed(rest, screen)).toBe(value);
        const memory = group("メモリ不足のとき", screen);
        expect(memory.closest(".cmux-set-row")?.hasAttribute("inert")).toBe(off);
        expect(button("自動で止める", memory).disabled).toBe(off);
      }
    };
    checkBoth("60 分", false);
    await click(button("しない", group(rest, screens[0])));
    checkBoth("しない", true);
    for (const value of ["30", "0"]) {
      await act(async () => {
        localStorage.setItem(AGENT_DORMANT_MINUTES_STORAGE_KEY, value);
        window.dispatchEvent(new StorageEvent("storage", { key: AGENT_DORMANT_MINUTES_STORAGE_KEY, newValue: value }));
      });
      checkBoth(value === "0" ? "しない" : "30 分", value === "0");
    }
  });

  it("keeps the saved timeout and allows a retry when storage rejects the change", async () => {
    writeDormantMinutes(30);
    await render();
    const rest = group("使っていない会話を止める");
    const blocked = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => { throw new Error("blocked"); });
    try {
      await click(button("しない", rest));
      expect(readDormantMinutes()).toBe(30);
      expect(pressed("使っていない会話を止める")).toBe("30 分");
      expect(row("メモリ不足のとき").hasAttribute("inert")).toBe(false);
      expect(find('[role="alert"]').textContent).toMatch(/保存できません.*もう一度/);
      await click(button("しない", rest));
      expect(readDormantMinutes()).toBe(0);
      expect(host.querySelector('[role="alert"]')).toBeNull();
    } finally {
      blocked.mockRestore();
    }
  });

  it("pairs all six number fields with their own heading when stacked", async () => {
    await render();
    await click(find(".cmux-set-opener", row("メモリ不足のとき")));
    const inputs = host.querySelectorAll<HTMLInputElement>("#cmux-memory-conditions input[type=number]");
    expect(inputs).toHaveLength(6);
    for (const input of inputs) {
      expect(input.closest("td")?.dataset.heading).toBe(input.getAttribute("aria-label"));
    }
  });

  it("offers three answers to low memory and starts on the notice", async () => {
    await render();
    expect([...group("メモリ不足のとき").querySelectorAll("button")].map((item) => item.textContent))
      .toEqual(["しない", "知らせる", "自動で止める"]);
    expect(pressed("メモリ不足のとき")).toBe("知らせる");
    await click(button("しない", group("メモリ不足のとき")));
    expect(useSettingsStore.getState().dormancyPressureMode).toBe("off");
    expect(useSettingsStore.getState().dormancyPressureSettings.enabled).toBe(false);
    await click(button("自動で止める", group("メモリ不足のとき")));
    expect(useSettingsStore.getState().dormancyPressureMode).toBe("auto");
    expect(useSettingsStore.getState().dormancyPressureSettings.enabled).toBe(true);
  });

  it("chooses whether the tab sweep asks before closing", async () => {
    useSettingsStore.setState({ autoSweepCloseWithoutConfirmation: false });
    await render();
    expect(pressed("タブ掃除で閉じるとき")).toBe("一覧で確認");
    await click(button("すぐ閉じる"));
    expect(useSettingsStore.getState().autoSweepCloseWithoutConfirmation).toBe(true);
  });

  it("no longer offers switches for advancing a plan or for the cards", async () => {
    await render();
    expect(host.textContent).not.toContain("先回りカード");
    expect(host.textContent).not.toContain("自律モード");
    expect(invoke).not.toHaveBeenCalledWith("autonomy_get_settings");
  });
});
