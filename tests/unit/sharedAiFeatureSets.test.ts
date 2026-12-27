// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import type { AiFeatureSet } from "../../src/lib/ipc";

vi.mock("../../src/lib/aiFeature", () => ({ refreshCodexModels: vi.fn() }));
vi.mock("../../src/stores/settingsStore", () => ({
  useSettingsStore: { getState: () => ({ setPresendReadingProvider: vi.fn() }) },
}));

type Table = Record<string, AiFeatureSet>;
type Notice = { source: string; featureRevision: number; patch: { ai_feature_sets: Table } };

async function openWindow(label: string, saved: Table) {
  vi.resetModules();
  const send = vi.fn(async (_patch: unknown) => {});
  let receive!: (event: { payload: Notice }) => void;
  vi.doMock("../../src/lib/windowContext", () => ({ windowLabel: () => label }));
  vi.doMock("../../src/lib/ipc", () => ({ setSharedSettings: send }));
  vi.doMock("@tauri-apps/api/event", () => ({
    listen: async (_name: string, handler: typeof receive) => {
      receive = handler;
      return () => {};
    },
  }));
  const { watchSharedSettings, sharedSettingsLoaded } = await import("../../src/lib/sharedSettings");
  const { useAiSettingsStore } = await import("../../src/stores/aiSettingsStore");
  const stop = watchSharedSettings();
  const ai = useAiSettingsStore.getState;
  ai().hydrateAiSettings({ aiLinkEnabled: true, aiFeatureSets: saved });
  sharedSettingsLoaded();
  return { send, ai, notify: (payload: Notice) => receive({ payload }), stop };
}

it("sends just the edited feature and applies the newest merged set in both windows", async () => {
  const base = { provider: "codex", model: "fixture", family: null, effort: "low" };
  const saved = { reply_draft: base };
  const a = await openWindow("main", saved);
  const b = await openWindow("mycmux-w2", saved);
  try {
    const presend = { provider: "claude-code", model: "haiku", family: "haiku", effort: "low" };
    const naming = { ...base, effort: "medium" };
    a.ai().setAiFeatureSet("presend", presend);
    b.ai().setAiFeatureSet("tab_naming", naming);
    await vi.waitFor(() => {
      expect(a.send).toHaveBeenCalledWith({ ai_feature_sets: { presend } });
      expect(b.send).toHaveBeenCalledWith({ ai_feature_sets: { tab_naming: naming } });
    });
    const first = { ...saved, presend };
    const merged = { ...first, tab_naming: naming };
    const one = { source: "main", featureRevision: 1, patch: { ai_feature_sets: first } };
    const two = { source: "mycmux-w2", featureRevision: 2, patch: { ai_feature_sets: merged } };
    a.notify(one);
    a.notify(two);
    b.notify(two);
    b.notify(one);
    for (const win of [a, b]) {
      expect(win.ai().aiFeatureSets).toEqual(merged);
      expect(win.send).toHaveBeenCalledOnce();
    }
    const restarted = await openWindow("main", a.ai().aiFeatureSets as Table);
    try {
      expect(restarted.ai().aiFeatureSets).toEqual(merged);
      restarted.ai().setAiFeatureSet("tab_naming", null);
      await vi.waitFor(() => expect(restarted.send).toHaveBeenCalledWith({ ai_feature_sets: { tab_naming: null } }));
      expect(restarted.ai().aiFeatureSets).toEqual(first);
    } finally {
      restarted.stop();
    }
  } finally {
    a.stop();
    b.stop();
  }
});
