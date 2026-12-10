// @vitest-environment jsdom
// The sidebar last-lines peek is opt-in (default off) and the choice survives a restart.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SETTINGS_STORE_VERSION } from "../../src/stores/settingsMigration";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined), emit: vi.fn() }));
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

async function freshStore() {
  vi.resetModules();
  return (await import("../../src/stores/settingsStore")).useSettingsStore;
}
function saved(state: Record<string, unknown>) {
  localStorage.setItem("mycmux-settings", JSON.stringify({ state, version: SETTINGS_STORE_VERSION }));
}
beforeEach(() => { localStorage.clear(); });
afterEach(() => { localStorage.clear(); vi.resetModules(); });

describe("sidebarLiveTailEnabled", () => {
  it("is off for a new install", async () => {
    expect((await freshStore()).getState().sidebarLiveTailEnabled).toBe(false);
  });
  it("is off for an existing user whose saved settings never mentioned it", async () => {
    saved({ showSplitRightButton: false, notificationsEnabled: false });
    const store = await freshStore();
    expect(store.getState().sidebarLiveTailEnabled).toBe(false);
    expect(store.getState().showSplitRightButton).toBe(false);
  });
  it.each([["a damaged value", "yes"], ["null", null], ["a number", 1]])("reads %s as off", async (_name, value) => {
    saved({ sidebarLiveTailEnabled: value });
    expect((await freshStore()).getState().sidebarLiveTailEnabled).toBe(false);
  });
  it("persists an explicit choice across a restart", async () => {
    const first = await freshStore();
    first.getState().setSidebarLiveTailEnabled(true);
    expect(JSON.parse(localStorage.getItem("mycmux-settings")!).state.sidebarLiveTailEnabled).toBe(true);
    expect((await freshStore()).getState().sidebarLiveTailEnabled).toBe(true);
    (await freshStore()).getState().setSidebarLiveTailEnabled(false);
    expect((await freshStore()).getState().sidebarLiveTailEnabled).toBe(false);
  });
  it("only an explicit true turns it on", async () => {
    const store = await freshStore();
    store.getState().setSidebarLiveTailEnabled("true" as unknown as boolean);
    expect(store.getState().sidebarLiveTailEnabled).toBe(false);
  });
});

describe("settings screen", () => {
  let host: HTMLDivElement, root: Root;
  beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
  afterEach(() => { act(() => root.unmount()); host.remove(); });
  it("shows an unchecked box under the layout section and toggles the store", async () => {
    const { useSettingsStore } = await import("../../src/stores/settingsStore");
    const { TabsAndInputTab } = await import("../../src/components/settings/tabs/TabsAndInputTab");
    useSettingsStore.setState({ sidebarLiveTailEnabled: false });
    act(() => root.render(<TabsAndInputTab />));
    const label = Array.from(host.querySelectorAll("label")).find(item => item.textContent?.includes("サイドバーにタブの出力を表示する"));
    const input = label?.querySelector<HTMLInputElement>("input[type='checkbox']");
    expect(input).toBeTruthy(); expect(input!.checked).toBe(false);
    expect(host.textContent).toContain("タブの出力があれば1行にまとめて表示");
    expect(host.textContent).toContain("直近の数行も読めます");
    expect(host.textContent).toContain("オフにするとこの一覧が消え");
    expect(host.textContent!.indexOf("レイアウト")).toBeLessThan(host.textContent!.indexOf("サイドバーにタブの出力を表示する"));
    expect(host.textContent!.indexOf("サイドバーにタブの出力を表示する")).toBeLessThan(host.textContent!.indexOf("タブのフォーカス"));
    act(() => input!.click());
    expect(useSettingsStore.getState().sidebarLiveTailEnabled).toBe(true);
  });
});
