// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: bridge.invoke }));
import { useUiStore } from "../../src/stores/uiStore";
import { JevApiKeyRow, JevSettingsSection } from "../../src/components/settings/tabs/JevSettingsSection";
import {
  DEFAULT_JEV_SETTINGS, loadJevSettings, saveJevSettings, testJevConnection, useJevSettingsStore,
} from "../../src/stores/jevSettingsStore";

let host: HTMLDivElement;
let root: Root;
const config = { ...DEFAULT_JEV_SETTINGS, enabled: true, hasApiKey: true, revision: "saved" };
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  useJevSettingsStore.setState({ ...DEFAULT_JEV_SETTINGS, loaded: false, error: null }, true);
  useUiStore.setState({ requestedJevApiKey: false, requestedSettingsTab: null });
  bridge.invoke.mockReset();
  bridge.invoke.mockResolvedValue(config);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

function button(label: string) {
  return [...host.querySelectorAll("button")].find((b) => b.textContent === label)!;
}

describe("Jev settings", () => {
  it("loads metadata once and never retains a key returned by an unexpected bridge response", async () => {
    bridge.invoke.mockResolvedValue({ ...config, apiKey: "must-not-retain" });
    await Promise.all([loadJevSettings(), loadJevSettings()]);
    expect(bridge.invoke).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(useJevSettingsStore.getState())).not.toContain("must-not-retain");
  });
  it("preserves the saved key when the replacement field is blank", async () => {
    await saveJevSettings(true, " typesafe/jev-1.13 ", " ");
    expect(bridge.invoke).toHaveBeenCalledWith("save_jev_settings", {
      enabled: true, model: "typesafe/jev-1.13", apiKey: null,
    });
    expect(useJevSettingsStore.getState().hasApiKey).toBe(true);
  });
  it("tests a draft key without writing settings", async () => {
    bridge.invoke.mockResolvedValue({ ok: true, elapsedMs: 650 });
    expect(await testJevConnection("typesafe/jev-1.13", "draft-test-only")).toBe(650);
    expect(bridge.invoke).toHaveBeenCalledWith("test_jev_connection", {
      model: "typesafe/jev-1.13", apiKey: "draft-test-only",
    });
    expect(useJevSettingsStore.getState().loaded).toBe(false);
  });
  it("opens the accounts key field once from tab rearrangement, without enabling a paid service", async () => {
    bridge.invoke.mockResolvedValue(DEFAULT_JEV_SETTINGS);
    await act(async () => { root.render(<JevSettingsSection aiEnabled />); });
    expect(host.textContent).toContain("Jev も使う");
    expect(host.querySelector("input")).toBeNull();
    expect(host.querySelector('[role="switch"]')).toBeNull();
    await act(async () => { button("API キーを追加").click(); });
    expect(useUiStore.getState().requestedSettingsTab).toBe("usage");
    useUiStore.getState().clearRequestedSettingsTab();
    await act(async () => { root.render(<JevApiKeyRow />); });
    const key = host.querySelector<HTMLInputElement>('input[type="password"]')!;
    expect(key).toBe(document.activeElement);
    expect(key.getAttribute("aria-label")).toBe("OpenRouter の API キー");
    expect(host.textContent).toContain("タブ再配置で Jev を選んだときだけ使う");
    expect(button("保存").disabled).toBe(true);
    await act(async () => { button("やめる").click(); });
    expect(host.querySelector("input")).toBeNull();
    await act(async () => { root.render(null); });
    await act(async () => { root.render(<JevApiKeyRow />); });
    expect(button("追加")).toBeDefined();
    expect(bridge.invoke).toHaveBeenCalledTimes(1);
  });
  it("adds a key without turning Jev on or keeping the draft in the markup or store", async () => {
    bridge.invoke.mockResolvedValueOnce(DEFAULT_JEV_SETTINGS).mockResolvedValue({ ...config, enabled: false });
    await act(async () => { root.render(<JevApiKeyRow />); });
    await act(async () => { button("追加").click(); });
    const input = host.querySelector<HTMLInputElement>('input[type="password"]')!;
    const draft = "x".repeat(16);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, draft);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(host.innerHTML).not.toContain(draft);
    await act(async () => { button("保存").click(); });
    expect(bridge.invoke).toHaveBeenLastCalledWith("save_jev_settings", {
      enabled: false, model: config.model, apiKey: draft,
    });
    expect(host.querySelector("input")).toBeNull();
    expect(JSON.stringify(useJevSettingsStore.getState())).not.toContain(draft);
    await act(async () => { root.render(<JevSettingsSection aiEnabled />); });
    expect(host.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("false");
  });
  it("picks a Jev model by mouse and keeps the saved key and switch", async () => {
    await act(async () => root.render(<JevApiKeyRow />));
    await act(async () => button("変える").click());
    const version = "typesafe/jev-1.13-20260917";
    await act(async () => button(version).click());
    expect(button(version).getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector<HTMLInputElement>('input:not([type="password"])')!.value).toBe(version);
    await act(async () => button("保存").click());
    expect(bridge.invoke).toHaveBeenLastCalledWith("save_jev_settings", {
      enabled: true, model: version, apiKey: null,
    });
  });
  it("keeps the saved custom Jev model available beside the default", async () => {
    const model = "typesafe/jev-custom";
    bridge.invoke.mockResolvedValue({ ...config, model });
    await act(async () => root.render(<JevApiKeyRow />));
    await act(async () => button("変える").click());
    expect(button(model).getAttribute("aria-pressed")).toBe("true");
    await act(async () => button(config.model).click());
    await act(async () => button(model).click());
    await act(async () => button("保存").click());
    expect(bridge.invoke).toHaveBeenLastCalledWith("save_jev_settings", { enabled: true, model, apiKey: null });
  });
  it("renders a saved-key placeholder with an empty password field and saves without exposing it", async () => {
    await act(async () => { root.render(<JevApiKeyRow />); });
    expect(host.querySelector('input[type="password"]')).toBeNull();
    await act(async () => { button("変える").click(); });
    const key = host.querySelector<HTMLInputElement>('input[type="password"]')!;
    expect(key.value).toBe("");
    expect(key.placeholder).toContain("登録済み");
    await act(async () => { button("保存").click(); });
    expect(bridge.invoke).toHaveBeenLastCalledWith("save_jev_settings", {
      enabled: true, model: "typesafe/jev-1.13", apiKey: null,
    });
    expect(host.querySelector("input")).toBeNull();
    expect(host.textContent).toContain("登録済み");
  });
  it.each(["missing_key", "unexpected_failure"])("points %s at the current OpenRouter key row", async error => {
    await act(async () => { root.render(<JevApiKeyRow />); });
    bridge.invoke.mockRejectedValueOnce(error);
    await act(async () => button("接続を試す").click());
    const message = host.querySelector('[role="alert"]')?.textContent;
    expect(message).toContain("「アカウント・使用量」の「OpenRouter の API キー」");
    expect(message).toContain(error === "missing_key" ? "登録" : "「接続を試す」");
  });
  it("names the current connection button in the disclosure and the Jev switch in the disabled notice", async () => {
    bridge.invoke.mockResolvedValueOnce({ ...config, enabled: false });
    await act(async () => { root.render(<JevSettingsSection aiEnabled />); });
    expect(host.querySelector("details")?.textContent).toContain("「接続を試す」");
    bridge.invoke.mockRejectedValueOnce("jev_disabled");
    await act(async () => host.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
    const message = host.querySelector('[role="alert"]')?.textContent;
    expect(message).toContain("「作業の補助と自動化」");
    expect(message).toContain("「Jev も使う」");
  });
  it("shows a useful authentication failure and keeps the form available", async () => {
    await act(async () => { root.render(<JevApiKeyRow />); });
    bridge.invoke.mockRejectedValue("authentication");
    const test = button("接続を試す");
    await act(async () => { test.click(); });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("認証に失敗");
    expect(test.disabled).toBe(false);
  });
  it("does not enable Jev when the global AI switch is off", async () => {
    await act(async () => { root.render(<JevSettingsSection aiEnabled={false} />); });
    expect(host.querySelector<HTMLButtonElement>('[role="switch"]')?.disabled).toBe(true);
  });
  it("S1F2R-009: reports disabling Jev role judgment without claiming attribute relayout is local-only and states simultaneous role judgment conditions", async () => {
    await act(async () => { root.render(<JevSettingsSection aiEnabled />); });
    bridge.invoke.mockResolvedValue({ ...config, enabled: false });
    const toggle = host.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(toggle.disabled).toBe(false);
    await act(async () => { toggle.click(); });
    expect(bridge.invoke).toHaveBeenLastCalledWith("save_jev_settings", {
      enabled: false, model: config.model, apiKey: null,
    });
    const statusText = host.querySelector('[role="status"]')?.textContent ?? "";
    expect(statusText).toContain("Jevによる役割判定をオフにしました");
    expect(statusText).not.toContain("タブ再配置は手元の材料だけを使います");
    expect(host.textContent).toContain("属性でまとめる");
    expect(host.textContent).toContain("OpenRouter");
    expect(host.textContent).not.toContain("3案と表示名は手元の材料から組みます");
  });
});
