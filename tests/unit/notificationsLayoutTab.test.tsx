// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NotificationsTab } from "../../src/components/settings/tabs/NotificationsTab";
import { TabsAndInputTab } from "../../src/components/settings/tabs/TabsAndInputTab";
import { useSettingsStore } from "../../src/stores/settingsStore";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

function checkboxFor(labelText: string): HTMLInputElement {
  const label = Array.from(container.querySelectorAll("label"))
    .find((item) => item.textContent?.includes(labelText));
  const input = label?.querySelector<HTMLInputElement>("input[type='checkbox']");
  if (!input) throw new Error(`Checkbox not found: ${labelText}`);
  return input;
}

beforeEach(() => {
  useSettingsStore.setState({
    notificationsEnabled: true,
    notificationSoundEnabled: true,
    toastAiActivityEnabled: true,
    toastUserActionEnabled: true,
    toastSystemEnabled: true,
    groupingApplyAnimationEnabled: true,
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("notification toast settings", () => {
  it("places the notification explanation before its sound setting and links to automation", () => {
    const onNavigate = vi.fn();
    act(() => root.render(<NotificationsTab onNavigate={onNavigate} />));
    const text = container.textContent ?? "";
    expect(text.indexOf("通知をオフにすると")).toBeGreaterThanOrEqual(0);
    expect(text.indexOf("通知サウンド")).toBeGreaterThanOrEqual(0);
    expect(text.indexOf("通知をオフにすると")).toBeLessThan(text.indexOf("通知サウンド"));
    const button = Array.from(container.querySelectorAll("button"))
      .find((item) => item.textContent === "「自動化」を開く");
    expect(button).toBeDefined();
    act(() => button!.click());
    expect(onNavigate).toHaveBeenCalledWith("automation");
  });
  it("dims and disables every child setting while the notification master is off", () => {
    useSettingsStore.setState({ notificationsEnabled: false });

    act(() => root.render(<NotificationsTab />));

    for (const label of ["通知サウンド", "AIが自動で行った作業の結果", "操作の結果", "システム・接続"]) {
      const checkbox = checkboxFor(label);
      expect(checkbox.disabled).toBe(true);
      expect(checkbox.checked).toBe(true);
      expect(checkbox.closest("label")?.style.color).toBe("var(--cmux-text-dim)");
      expect(checkbox.closest("label")?.style.cursor).toBe("not-allowed");
    }
  });

  it("updates each toast category without changing the other categories", () => {
    act(() => root.render(<NotificationsTab />));

    act(() => checkboxFor("AIが自動で行った作業の結果").click());

    expect(useSettingsStore.getState()).toMatchObject({
      toastAiActivityEnabled: false,
      toastUserActionEnabled: true,
      toastSystemEnabled: true,
    });
    expect(container.textContent).toContain("失敗・エラーは通知設定に関わらず常に表示します。");
  });

  it("shows the grouping apply animation setting in TabsAndInputTab enabled by default and persists its toggle", () => {
    expect(useSettingsStore.getInitialState().groupingApplyAnimationEnabled).toBe(true);
    act(() => root.render(<TabsAndInputTab />));

    const checkbox = checkboxFor("タブ再配置の動きを表示する");
    expect(checkbox.checked).toBe(true);
    expect(container.textContent).toContain("Windows でアニメーション効果をオフにしている場合も同じです。");

    act(() => checkbox.click());
    expect(useSettingsStore.getState().groupingApplyAnimationEnabled).toBe(false);
  });
});
