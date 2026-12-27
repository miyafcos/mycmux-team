// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue(null), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn().mockResolvedValue(() => {}), emit: vi.fn() }));

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => { document.body.replaceChildren(); });

describe("pane focus setting", () => {
  it.each([6, 7])("S01 defaults missing version %s fields to click", async (version) => {
    localStorage.setItem("mycmux-settings", JSON.stringify({ version, state: { notificationsEnabled: false } }));
    const { useSettingsStore } = await import("../../src/stores/settingsStore");
    expect(useSettingsStore.getState().paneFocusMode).toBe("click");
    expect(useSettingsStore.getState().notificationsEnabled).toBe(false);
  });

  it.each([null, false, true, 0, {}, [], "", "CLICK", "Hover", "invalid", "click", "hover"])(
    "S01 normalizes persisted and setter value %j", async (value) => {
      localStorage.setItem("mycmux-settings", JSON.stringify({ version: 7, state: { paneFocusMode: value } }));
      const { useSettingsStore } = await import("../../src/stores/settingsStore");
      const expected = value === "hover" ? "hover" : "click";
      expect(useSettingsStore.getState().paneFocusMode).toBe(expected);
      useSettingsStore.getState().setPaneFocusMode("hover");
      useSettingsStore.getState().setPaneFocusMode(value as any);
      expect(useSettingsStore.getState().paneFocusMode).toBe(expected);
    },
  );

  it("S02 defaults fresh installs and round trips both modes at version 7", async () => {
    const { useSettingsStore } = await import("../../src/stores/settingsStore");
    expect(useSettingsStore.getState().paneFocusMode).toBe("click");
    for (const mode of ["hover", "click"] as const) {
      useSettingsStore.getState().setPaneFocusMode(mode);
      expect(JSON.parse(localStorage.getItem("mycmux-settings")!)).toMatchObject({ version: 7, state: { paneFocusMode: mode } });
      await useSettingsStore.persist.rehydrate();
      expect(useSettingsStore.getState().paneFocusMode).toBe(mode);
    }
  });

  it("S01 review: missing field on rehydrate resets an already-hover window to click", async () => {
    const { useSettingsStore } = await import("../../src/stores/settingsStore");
    useSettingsStore.getState().setPaneFocusMode("hover");
    localStorage.setItem("mycmux-settings", JSON.stringify({ version: 7, state: { notificationsEnabled: false } }));
    await useSettingsStore.persist.rehydrate();
    expect(useSettingsStore.getState().paneFocusMode).toBe("click");
    expect(useSettingsStore.getState().notificationsEnabled).toBe(false);
  });

  it("renders two live buttons independent of notifications", async () => {
    const { useSettingsStore } = await import("../../src/stores/settingsStore");
    const { TabsAndInputTab } = await import("../../src/components/settings/tabs/TabsAndInputTab");
    useSettingsStore.getState().setNotificationsEnabled(false);
    const host = document.createElement("div"); document.body.append(host);
    const root = createRoot(host);
    await act(async () => { root.render(createElement(TabsAndInputTab)); });
    const group = host.querySelector('[role="group"][aria-label="入力先の選び方"]')!;
    const buttons = [...group.querySelectorAll("button")];
    expect(buttons.map((button) => button.textContent)).toEqual(["クリック", "マウスを乗せる"]);
    expect(buttons.every((button) => !button.disabled && button.tabIndex === 0)).toBe(true);
    expect(group.closest(".cmux-set-row")!.textContent).toContain("打った文字が入るタブ");
    await act(async () => { buttons[1].click(); });
    expect(useSettingsStore.getState().paneFocusMode).toBe("hover");
    expect(buttons[1].getAttribute("aria-pressed")).toBe("true");
    await act(async () => { useSettingsStore.getState().setPaneFocusMode("click"); });
    expect(buttons[0].getAttribute("aria-pressed")).toBe("true");
    await act(async () => { root.unmount(); });
  });
});
