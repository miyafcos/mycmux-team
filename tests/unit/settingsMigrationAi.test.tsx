// @vitest-environment jsdom
// Moving a 0.91.4 data.json to this version, and keeping every window on the
// same values (設定の項目).
import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  loadFails: false,
  label: "main",
  adoptionFails: false,
  save: vi.fn(async (_data: import("../../src/lib/ipc").PersistentData) => {}),
  share: vi.fn(async (_patch: Record<string, unknown>) => {}),
  events: new Map<string, (event: { payload: unknown }) => void>(),
}));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({
  label: mocks.label, onCloseRequested: async () => () => {}, destroy: async () => {},
}) }));
vi.mock("@tauri-apps/api/event", () => ({ emitTo: async () => {}, listen: async (name: string, handler: (event: { payload: unknown }) => void) => {
  mocks.events.set(name, handler); return () => {};
} }));
vi.mock("../../src/lib/ipc", async (original) => {
  const actual = await original<typeof import("../../src/lib/ipc")>();
  return { ...actual,
    claimLeader: async () => true,
    loadPersistentData: async () => {
      if (mocks.loadFails) throw new Error("unreadable");
      return { supported: true, schemaVersion: 1,
        data: { schema_version: 1, workspaces: [], settings: { ...mocks.settings } } };
    },
    savePersistentData: mocks.save,
    setSharedSettings: mocks.share,
    getAppSettings: async () => ({ ...mocks.settings, schema_version: 1 }),
    takePendingAdoption: async () => {
      if (mocks.adoptionFails) throw new Error("adoption failed");
      return [];
    },
    getWindowFragments: async () => [],
    publishWindowFragment: async () => {}, getPtyMetadataSnapshot: async () => ({}),
    listRunningSessionIds: async () => [], readAgentSessionMappings: async () => ({}),
    listPets: async () => [], setAppFrontendVisible: async () => {},
  };
});

import { useWorkspacePersist } from "../../src/components/layout/SocketListener";
import { attachGlobalFontZoom } from "../../src/components/terminal/terminalMouseInputFilter";
import { AI_PROVIDERS, INITIAL_AI_SETS } from "../../src/lib/aiModels";
import { SHARED_SETTINGS_EVENT } from "../../src/lib/sharedSettings";
import { resetWindowContextCacheForTests } from "../../src/lib/windowContext";
import { __resetPersistenceCoordinatorForTests, getPersistentSchemaState } from "../../src/lib/workspacePersistenceCoordinator";
import { useAiSettingsStore } from "../../src/stores/aiSettingsStore";
import { useKeybindingStore } from "../../src/stores/keybindingStore";
import { usePetSettingsStore } from "../../src/stores/petSettingsStore";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { displayedBackground, useThemeStore } from "../../src/stores/themeStore";

const BASE = { theme_id: "default", font_size: 14, line_height: 1.2, font_family: "monospace" };
const OLD = { ...BASE, ai_provider: "codex", ai_model: "gpt-5.6-luna", ai_enabled: true };
const ai = () => useAiSettingsStore.getState();
const screen = () => useSettingsStore.getState();

describe("first start on a 0.91.4 data.json", () => {
  let root: Root | null = null;
  beforeEach(() => {
    localStorage.clear();
    mocks.save.mockClear();
    mocks.share.mockClear();
    mocks.events.clear();
    mocks.loadFails = false;
    mocks.label = "main";
    mocks.adoptionFails = false;
    resetWindowContextCacheForTests();
    __resetPersistenceCoordinatorForTests();
    ai().resetAiSettings();
    useKeybindingStore.getState().resetAll();
    useThemeStore.setState({ chatFontSize: null });
    useSettingsStore.setState({ presendReadingProvider: "claude", presendReadingEnabled: false, paneComposerEnabled: true });
  });
  afterEach(async () => { await unmount(); });

  async function unmount() {
    if (root) await act(async () => root!.unmount());
    root = null;
  }
  async function boot(settings: Record<string, unknown>) {
    mocks.settings = settings;
    root = createRoot(document.createElement("div"));
    const Harness = () => { useWorkspacePersist(); return null; };
    await act(async () => root!.render(createElement(Harness)));
    if (!mocks.loadFails) {
      await vi.waitFor(() => expect(getPersistentSchemaState().status).toBe("supported"), { timeout: 10_000 });
    }
  }
  const saved = () => mocks.save.mock.lastCall?.[0].settings;
  const waitForSave = (expected: Record<string, unknown>) =>
    vi.waitFor(() => expect(saved()).toMatchObject(expected), { timeout: 10_000 });

  it.each([
    ["codex", "gpt-5.6-luna", "gpt-6.3-astra", "astra"],
    ["claude-code", "claude-haiku-4-5-20251001", "haiku", "haiku"],
  ])("moves the previous initial %s model %s to the new set", async (provider, before, after, family) => {
    await boot({ ...OLD, ai_provider: provider, ai_model: before });
    expect(ai()).toMatchObject({ aiModel: after, aiModelFamily: family, aiEffort: "low", aiLinkEnabled: true });
    await waitForSave({ ai_model: after, ai_model_family: family, ai_effort: "low", ai_link_enabled: true });
    expect(mocks.share).toHaveBeenCalledWith(expect.objectContaining({ ai_model_family: family, ai_link_enabled: true }));
  }, 30_000);

  it.each([
    ["codex", "gpt-6.1-sol"],
    ["codex", "gpt-6.1-terra"],
    ["claude-code", "claude-opus-5"],
    ["claude-code", "claude-fable-5-2"],
  ])("keeps the %s model %s someone chose", async (provider, model) => {
    await boot({ ...OLD, ai_provider: provider, ai_model: model });
    expect(ai()).toMatchObject({ aiModel: model, aiModelFamily: null, aiEffort: null });
    await waitForSave({ ai_model: model, ai_model_family: null });
  }, 30_000);

  it("keeps the AI switch off", async () => {
    await boot({ ...OLD, ai_enabled: false });
    expect(ai()).toMatchObject({ aiEnabled: false, aiLinkEnabled: false });
    await waitForSave({ ai_link_enabled: false, ai_enabled: false });
  }, 30_000);

  it("keeps the check before sending on Claude Code when the shared service is Codex", async () => {
    useSettingsStore.setState({ presendReadingEnabled: true });
    await boot(OLD);
    expect(ai().aiFeatureSets).toEqual({ presend: { provider: "claude-code", model: "haiku", family: "haiku", effort: "low" } });
    expect(screen().presendReadingProvider).toBe("claude");
    expect(screen().presendReadingEnabled).toBe(true);
    await waitForSave({ ai_feature_sets: ai().aiFeatureSets });
  }, 30_000);

  it("keeps the check before sending on Codex when the shared service is Claude Code", async () => {
    useSettingsStore.setState({ presendReadingProvider: "codex" });
    await boot({ ...OLD, ai_provider: "claude-code", ai_model: "claude-opus-5" });
    expect(ai().aiFeatureSets.presend).toEqual({ provider: "codex", ...INITIAL_AI_SETS.codex });
    expect(screen().presendReadingProvider).toBe("codex");
  }, 30_000);

  it("writes no set of its own when the two already agree", async () => {
    await boot({ ...OLD, ai_provider: "claude-code", ai_model: "claude-opus-5" });
    expect(ai().aiFeatureSets).toEqual({});
  }, 30_000);

  it("starts a new user with every feature on the shared set and both switches off", async () => {
    await boot({ ...OLD, ai_model: "gpt-6.3-astra", ailog_auto_summary_enabled: false });
    expect(ai()).toMatchObject({ aiModelFamily: "astra", aiEffort: "low", aiFeatureSets: {} });
    expect(screen().presendReadingProvider).toBe("codex");
    expect(screen().presendReadingEnabled).toBe(false);
    expect(screen().replyDraftSuggestionsEnabled).toBe(false);
  }, 30_000);

  it("runs only once", async () => {
    await boot({ ...OLD, ai_link_enabled: true });
    expect(ai()).toMatchObject({ aiModel: "gpt-5.6-luna", aiModelFamily: null, aiFeatureSets: {} });
  }, 30_000);

  it("calls no AI when data.json cannot be read", async () => {
    useSettingsStore.setState({ presendReadingEnabled: true });
    mocks.loadFails = true;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await boot(OLD);
    await vi.waitFor(() => expect(ai().aiEnabled).toBe(false), { timeout: 10_000 });
    expect(mocks.share).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  }, 30_000);

  it("leaves AI on in every window when a later step of a window's start fails", async () => {
    mocks.label = "mycmux-w2";
    mocks.adoptionFails = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.settings = { ...OLD, ai_link_enabled: true };
    root = createRoot(document.createElement("div"));
    const Harness = () => { useWorkspacePersist(); return null; };
    await act(async () => root!.render(createElement(Harness)));
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(
      "[persist] Failed to hydrate child window:", expect.anything(),
    ), { timeout: 10_000 });
    expect(ai().aiEnabled).toBe(true);
    expect(mocks.share).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  }, 30_000);

  it("drops a local scene drag when another window switches to a solid background", async () => {
    await boot({ ...OLD, ai_link_enabled: true, theme_tweaks: { background: { mode: "scene", sceneOpacity: 0.9 } } });
    mocks.share.mockClear();
    const state = useThemeStore.getState;
    const tweaks = state().themeTweaks;
    act(() => state().previewDrag({ background: { sceneOpacity: 0.42 } }));
    expect(displayedBackground(state())).toMatchObject({ mode: "scene", sceneOpacity: 0.42 });
    const receive = (patch: Record<string, unknown>) => act(() => {
      mocks.events.get(SHARED_SETTINGS_EVENT)!({ payload: { source: "mycmux-w2", patch } });
    });
    receive({ font_size: 16 });
    expect(displayedBackground(state()).sceneOpacity).toBe(0.42);
    const sameBackground = Object.fromEntries(Object.entries(tweaks.background).reverse());
    receive({ theme_tweaks: { ...tweaks, enabled: !tweaks.enabled, background: sameBackground } });
    expect(displayedBackground(state()).sceneOpacity).toBe(0.42);
    const changed = { theme_tweaks: { ...tweaks, background: { ...tweaks.background, mode: "solid" } } };
    receive(changed);
    expect(state().dragPreview).toBeNull();
    expect(displayedBackground(state())).toMatchObject({ mode: "solid", sceneOpacity: 0.9 });
    await waitForSave(changed);
    expect(mocks.share).not.toHaveBeenCalled();
  }, 30_000);

  it("shows and saves the look, keys and characters another window changed", async () => {
    await boot({ ...OLD, ai_link_enabled: true });
    mocks.share.mockClear();
    const changed = {
      theme_id: "chikurin", font_size: 18, line_height: 1.6, ui_density: "relaxed", ui_font_scale: 1.2,
      keybindings: { "sidebar.toggle": "ctrl+shift+b" }, pet_new_ws_mode: "fixed", pet_fixed_id: "cat",
    };
    act(() => mocks.events.get(SHARED_SETTINGS_EVENT)!({ payload: { source: "mycmux-w2", patch: changed } }));
    expect(useThemeStore.getState()).toMatchObject({ themeId: "chikurin", fontSize: 18, lineHeight: 1.6 });
    expect(useThemeStore.getState().theme.id).toBe("chikurin");
    expect(useKeybindingStore.getState().getShortcutForAction("sidebar.toggle")).toBe("ctrl+shift+b");
    expect(usePetSettingsStore.getState()).toMatchObject({ petNewWorkspaceMode: "fixed", petFixedId: "cat" });
    await waitForSave(changed);
    expect(mocks.share).not.toHaveBeenCalled();
  }, 30_000);

  it("sends the look, keys and characters changed here to the other windows", async () => {
    await boot({ ...OLD, ai_link_enabled: true });
    mocks.share.mockClear();
    act(() => useThemeStore.getState().setTheme("chikurin"));
    act(() => useThemeStore.getState().setFontSize(18));
    act(() => useKeybindingStore.getState().setOverride("sidebar.toggle", "ctrl+shift+b"));
    act(() => usePetSettingsStore.getState().setPetNewWorkspaceMode("fixed"));
    await vi.waitFor(() => expect(mocks.share).toHaveBeenCalledTimes(4), { timeout: 10_000 });
    const [theme, size, keys, pets] = mocks.share.mock.calls.map(([patch]) => patch);
    expect(theme).toMatchObject({ theme_id: "chikurin" });
    expect([size, keys, pets]).toEqual([
      { font_size: 18 },
      { keybindings: { "sidebar.toggle": "ctrl+shift+b" } },
      { pet_new_ws_mode: "fixed" },
    ]);
  }, 30_000);

  it("sends a change to the other windows and the AI calls while saving fails", async () => {
    await boot({ ...OLD, ai_link_enabled: true });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.save.mockRejectedValue(new Error("disk full"));
    mocks.save.mockClear();
    mocks.share.mockClear();
    act(() => ai().setAiEffort("high"));
    await vi.waitFor(() => expect(mocks.save).toHaveBeenCalled(), { timeout: 10_000 });
    expect(mocks.share).toHaveBeenCalledWith({ ai_effort: "high" });
    await unmount();
    mocks.save.mockReset();
    vi.restoreAllMocks();
  }, 30_000);

  it("saves what another window changed, without sending it back", async () => {
    await boot({ ...OLD, ai_link_enabled: true });
    mocks.share.mockClear();
    const changed = {
      ai_link_enabled: false, ai_enabled: false, ai_model_family: "sol", ai_effort: "high",
      ai_feature_sets: { presend: { provider: "codex", model: "gpt-next-sol", family: "sol", effort: "low" } },
      chat_font_size: 18, ailog_auto_summary_enabled: true, tab_naming_ai_enabled: false,
      ai_provider: "codex", auto_pane_naming_enabled: false,
      auto_workspace_naming_enabled: false, reply_draft_suggestions_enabled: true,
    };
    act(() => mocks.events.get(SHARED_SETTINGS_EVENT)!({ payload: { source: "mycmux-w2", patch: changed } }));
    expect(ai()).toMatchObject({ aiEnabled: false, aiModelFamily: "sol", tabNamingAiEnabled: false });
    expect(useThemeStore.getState().chatFontSize).toBe(18);
    await waitForSave(changed);
    expect(mocks.share).not.toHaveBeenCalled();
  }, 30_000);

  it("sends a change made here to the other windows, and moves the check's destination with it", async () => {
    await boot({ ...OLD, ai_link_enabled: true, ai_model: "gpt-6.3-astra" });
    mocks.share.mockClear();
    act(() => ai().setAiProvider("claude-code"));
    act(() => useThemeStore.getState().setChatFontSize(16));
    await vi.waitFor(() => expect(mocks.share).toHaveBeenCalledTimes(2), { timeout: 10_000 });
    expect(mocks.share.mock.calls.map(([patch]) => patch)).toEqual([
      { ai_provider: "claude-code", ai_model: "haiku", ai_model_family: "haiku" },
      { chat_font_size: 16 },
    ]);
    expect(screen().presendReadingProvider).toBe("claude");
    act(() => ai().setAiFeatureSet("presend", { provider: "codex", ...INITIAL_AI_SETS.codex }));
    expect(screen().presendReadingProvider).toBe("codex");
  }, 30_000);

  it("saves and shares a conversation size set with Ctrl+wheel", async () => {
    await boot(BASE);
    useThemeStore.setState({ uiDensity: "standard", uiFontScale: 1 });
    const area = document.body.appendChild(document.createElement("div"));
    area.setAttribute("data-conversation-text", "");
    const detach = attachGlobalFontZoom(window);
    try {
      area.dispatchEvent(new WheelEvent("wheel", { ctrlKey: true, deltaY: -100, bubbles: true, cancelable: true }));
      await vi.waitFor(() => expect(mocks.share).toHaveBeenCalledWith({ chat_font_size: 15 }), { timeout: 10_000 });
      await waitForSave({ chat_font_size: 15, font_size: 14 });
    } finally {
      detach();
      area.remove();
    }
  }, 30_000);
});

it("uses the same initial models on both sides", () => {
  const rust = readFileSync("src-tauri/src/ai/mod.rs", "utf8");
  expect(rust).toContain(`INITIAL_CODEX_MODEL: &str = "${INITIAL_AI_SETS.codex.model}"`);
  expect(rust).toContain(`INITIAL_CLAUDE_MODEL: &str = "${INITIAL_AI_SETS["claude-code"].model}"`);
  expect(AI_PROVIDERS.map((provider) => provider.defaultModel))
    .toEqual([INITIAL_AI_SETS.codex.model, INITIAL_AI_SETS["claude-code"].model]);
});
