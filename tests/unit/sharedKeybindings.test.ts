// @vitest-environment jsdom

import { expect, it, vi } from "vitest";
import { createKeybindingStore } from "../../src/stores/keybindingStore";

vi.mock("../../src/lib/aiFeature", () => ({ refreshCodexModels: vi.fn() }));
vi.mock("../../src/stores/settingsStore", () => ({ useSettingsStore: {} }));

type Table = Record<string, string>;
type Notice = { source: string; keyRevision: number; patch: { keybindings: Table } };

async function openWindow(label: string) {
  // Each webview owns its subscriptions, startup queue and key lookup.
  vi.resetModules();
  const store = createKeybindingStore();
  const send = vi.fn(async (_patch: unknown) => {});
  let receive!: (event: { payload: Notice }) => void;
  vi.doMock("../../src/stores/keybindingStore", () => ({ useKeybindingStore: store }));
  vi.doMock("../../src/lib/windowContext", () => ({ windowLabel: () => label }));
  vi.doMock("../../src/lib/ipc", () => ({ setSharedSettings: send }));
  vi.doMock("@tauri-apps/api/event", () => ({
    listen: async (_name: string, handler: typeof receive) => {
      receive = handler;
      return () => {};
    },
  }));
  const { watchSharedSettings, sharedSettingsLoaded } = await import("../../src/lib/sharedSettings");
  const stop = watchSharedSettings();
  store.getState().hydrateOverrides({ "workspace.new": "ctrl+shift+i" });
  sharedSettingsLoaded();
  return { send, keys: store.getState, notify: (payload: Notice) => receive({ payload }), stop };
}

it("converges after two windows edit different rows before either hears about the other", async () => {
  const a = await openWindow("main");
  const b = await openWindow("mycmux-w2");
  try {
    a.keys().setOverride("sidebar.toggle", "");
    b.keys().setOverride("pane.close", "ctrl+plus");
    await vi.waitFor(() => {
      expect(a.send).toHaveBeenCalledWith({ keybindings: { "sidebar.toggle": "" } });
      expect(b.send).toHaveBeenCalledWith({ keybindings: { "pane.close": "ctrl+plus" } });
    });

    const first = { "workspace.new": "ctrl+shift+i", "sidebar.toggle": "" };
    const both = { ...first, "pane.close": "ctrl+plus" };
    const one = { source: "main", keyRevision: 1, patch: { keybindings: first } };
    const two = { source: "mycmux-w2", keyRevision: 2, patch: { keybindings: both } };
    a.notify(one);
    a.notify(two);
    b.notify(two);
    b.notify(one);
    for (const win of [a, b]) {
      expect(win.keys().overrides).toEqual(both);
      expect(win.keys().getActionsForShortcut("ctrl+plus")).toContain("pane.close");
      expect(win.send).toHaveBeenCalledOnce();
    }

    b.keys().clearOverride("workspace.new");
    await vi.waitFor(() => expect(b.send).toHaveBeenLastCalledWith({ keybindings: { "workspace.new": null } }));
    a.keys().resetAll();
    await vi.waitFor(() => expect(a.send).toHaveBeenLastCalledWith({
      keybindings: { "workspace.new": null, "sidebar.toggle": null, "pane.close": null },
    }));
    expect(a.send).toHaveBeenCalledTimes(2);
    expect(b.send).toHaveBeenCalledTimes(2);
  } finally {
    a.stop();
    b.stop();
  }
});
