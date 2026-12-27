// @vitest-environment jsdom
// The settings this version adds are read from data.json, saved back and watched.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  save: vi.fn(async (_data: import("../../src/lib/ipc").PersistentData) => {}),
}));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({
  label: "main", onCloseRequested: async () => () => {}, destroy: async () => {},
}) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {}, emitTo: async () => {} }));
vi.mock("../../src/lib/ipc", async (original) => {
  const actual = await original<typeof import("../../src/lib/ipc")>();
  return { ...actual,
    claimLeader: async () => true,
    loadPersistentData: async () => ({ supported: true, schemaVersion: 1,
      data: { schema_version: 1, workspaces: [], settings: { ...mocks.settings } } }),
    savePersistentData: mocks.save,
    takePendingAdoption: async () => [], getWindowFragments: async () => [],
    publishWindowFragment: async () => {}, getPtyMetadataSnapshot: async () => ({}),
    listRunningSessionIds: async () => [], readAgentSessionMappings: async () => ({}),
    listPets: async () => [], setAppFrontendVisible: async () => {},
  };
});

import { hydrateAiSettingsFromDataJson, useWorkspacePersist } from "../../src/components/layout/SocketListener";
import { aiFeatureSet } from "../../src/lib/aiFeature";
import { aiNamingOn } from "../../src/lib/tabNames";
import { __resetPersistenceCoordinatorForTests, getPersistentSchemaState } from "../../src/lib/workspacePersistenceCoordinator";
import { useAiSettingsStore } from "../../src/stores/aiSettingsStore";
import { useThemeStore } from "../../src/stores/themeStore";

const BASE = { theme_id: "default", font_size: 14, line_height: 1.2, font_family: "monospace" };
const ITEMS = {
  ai_link_enabled: true,
  ai_model_family: "terra",
  ai_effort: "high",
  ai_feature_sets: { presend: { provider: "claude-code", model: "haiku", family: "haiku", effort: "low" } },
  chat_font_size: 18,
  ailog_auto_summary_enabled: true,
  tab_naming_ai_enabled: false,
};

describe("settings added in this version", () => {
  let root: Root;
  beforeEach(() => {
    localStorage.clear();
    mocks.save.mockClear();
    __resetPersistenceCoordinatorForTests();
    useAiSettingsStore.getState().resetAiSettings();
    useThemeStore.setState({ chatFontSize: null });
    root = createRoot(document.createElement("div"));
  });
  afterEach(async () => { await act(async () => root.unmount()); });

  async function boot(settings: Record<string, unknown>) {
    mocks.settings = { ...BASE, ...settings };
    const Harness = () => { useWorkspacePersist(); return null; };
    await act(async () => root.render(createElement(Harness)));
    await vi.waitFor(() => expect(getPersistentSchemaState().status).toBe("supported"), { timeout: 10_000 });
  }
  const savedSettings = () => mocks.save.mock.lastCall?.[0].settings;

  it("reads the items and writes them back on a later save", async () => {
    await boot({ ai_provider: "codex", ai_model: "gpt-next-terra", ai_enabled: true, ...ITEMS });
    expect(useAiSettingsStore.getState()).toMatchObject({
      aiLinkEnabled: true, aiEnabled: true, aiModelFamily: "terra", aiEffort: "high",
      aiFeatureSets: ITEMS.ai_feature_sets, ailogAutoSummaryEnabled: true, tabNamingAiEnabled: false,
    });
    expect(useThemeStore.getState().chatFontSize).toBe(18);

    act(() => useThemeStore.getState().setChatFontSize(20));
    await vi.waitFor(() => expect(savedSettings()).toMatchObject({ ...ITEMS, chat_font_size: 20 }), { timeout: 10_000 });
  }, 30_000);

  it.each([
    ["ai_link_enabled", () => useAiSettingsStore.getState().setAiEnabled(false), false],
    ["ai_model_family", () => useAiSettingsStore.getState().setAiModelFamily("sol"), "sol"],
    ["ai_effort", () => useAiSettingsStore.getState().setAiEffort("medium"), "medium"],
    ["ai_feature_sets", () => useAiSettingsStore.getState().setAiFeatureSet("presend", null), {}],
    ["ailog_auto_summary_enabled", () => useAiSettingsStore.getState().setAilogAutoSummaryEnabled(false), false],
    ["tab_naming_ai_enabled", () => useAiSettingsStore.getState().setTabNamingAiEnabled(true), true],
  ] as const)("saves after %s changes on its own", async (key, change, expected) => {
    await boot({ ai_provider: "codex", ai_model: "gpt-next-terra", ai_enabled: true, ...ITEMS });
    mocks.save.mockClear();
    act(change);
    await vi.waitFor(() => expect(savedSettings()?.[key]).toEqual(expected), { timeout: 10_000 });
  }, 30_000);

  it("starts naming from older settings and reloads separate suggestion and sweep models", async () => {
    await boot({
      ai_provider: "codex", ai_model: "gpt-5.6-luna", ai_enabled: true, auto_pane_naming_enabled: true,
    });
    expect(aiNamingOn()).toBe(true);
    const naming = { provider: "claude-code", family: "sonnet", model: "sonnet", effort: "high" };
    const sweep = { provider: "codex", family: "terra", model: "gpt-6.1-terra", effort: "low" };
    act(() => {
      useAiSettingsStore.getState().setAiFeatureSet("tab_sweep", sweep);
      useAiSettingsStore.getState().setAiFeatureSet("tab_naming", naming);
      useAiSettingsStore.getState().setTabNamingAiEnabled(false);
    });
    await vi.waitFor(() => expect(savedSettings()).toMatchObject({
      tab_naming_ai_enabled: false, ai_feature_sets: { tab_naming: naming, tab_sweep: sweep },
    }), { timeout: 10_000 });
    const saved = JSON.parse(JSON.stringify(savedSettings()));
    act(() => {
      useAiSettingsStore.getState().resetAiSettings();
      hydrateAiSettingsFromDataJson(saved);
    });
    expect(aiNamingOn()).toBe(false);
    expect(aiFeatureSet("tab_naming")).toEqual(naming);
    expect(aiFeatureSet("tab_sweep")).toEqual(sweep);
  }, 30_000);

  it("keeps the AI switch off when only the older value says so", async () => {
    await boot({ ai_provider: "codex", ai_model: "gpt-next-terra", ai_enabled: false });
    expect(useAiSettingsStore.getState().aiEnabled).toBe(false);
  }, 30_000);

  it("follows the new switch over the older value", async () => {
    await boot({ ai_provider: "codex", ai_model: "gpt-next-terra", ai_enabled: false, ai_link_enabled: true });
    expect(useAiSettingsStore.getState().aiEnabled).toBe(true);
  }, 30_000);

  it("drops the family when a model name is typed", () => {
    useAiSettingsStore.getState().setAiModelFamily("sol");
    useAiSettingsStore.getState().setAiModel("internal-eval-build");
    expect(useAiSettingsStore.getState().aiModelFamily).toBeNull();
  });

  it("keeps the conversation text size unset until it is changed, and in 10-24", () => {
    expect(useThemeStore.getState().chatFontSize).toBeNull();
    useThemeStore.getState().setChatFontSize(8);
    expect(useThemeStore.getState().chatFontSize).toBe(10);
    useThemeStore.getState().setChatFontSize(40);
    expect(useThemeStore.getState().chatFontSize).toBe(24);
  });
});
