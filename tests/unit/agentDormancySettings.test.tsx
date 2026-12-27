// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AutomationTab } from "../../src/components/settings/tabs/AutomationTab";
import { AgentDormancyCandidates } from "../../src/components/layout/AgentDormancyCandidates";
import { DEFAULT_DORMANCY_PRESSURE_SETTINGS, resolveDormantResumeIdentity } from "../../src/lib/agentDormancy";
import type { PaneTab } from "../../src/types";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { AGENT_DORMANCY_REVIEW_EVENT, useAgentDormancyStore } from "../../src/stores/agentDormancyStore";

let host: HTMLDivElement;
let root: Root;
const previousSettings = useSettingsStore.getState();
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useSettingsStore.setState({ dormancyPressureMode: null, dormancyPressureSettings: { ...DEFAULT_DORMANCY_PRESSURE_SETTINGS } });
  useAgentDormancyStore.setState({ sampled: false, proposals: [], approvals: {} });
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove();
  useSettingsStore.setState(previousSettings);
  useAgentDormancyStore.setState({ sampled: false, proposals: [], approvals: {} });
  vi.unstubAllGlobals();
});

describe("pressure dormancy settings and review", () => {
  it("keeps claude-codex, Grok and Gemini sessions running", () => {
    for (const agentKind of ["claude-codex", "grok", "antigravity"] as const) {
      expect(resolveDormantResumeIdentity({ id: "tab", sessionId: "pty", agentKind, agentSessionId: "saved" } as PaneTab)).toBeNull();
    }
  });
  it("edits the conditions in gigabytes and keeps them in MiB", async () => {
    await act(async () => root.render(<AutomationTab />));
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.startsWith("条件"))!.click());
    const memory = host.querySelector<HTMLInputElement>("[aria-label='空きメモリ（通常）']")!;
    expect(memory.value).toBe("2");
    expect(host.querySelector<HTMLInputElement>("[aria-label='タブの数（早め）']")?.value).toBe("60");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(memory, "1.5");
      memory.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      memory.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    expect(useSettingsStore.getState().dormancyPressureSettings.memoryPressureMiB).toBe(1536);
  });
  it.each(["blur", "Enter"])("saves 15 to 20 only on %s, leaving the other five numbers alone", async (finish) => {
    await act(async () => root.render(<AutomationTab />));
    await act(async () => [...host.querySelectorAll("button")].find((item) => item.textContent?.startsWith("条件"))!.click());
    const before = { ...useSettingsStore.getState().dormancyPressureSettings };
    expect(before).toMatchObject({ pressureIdleMinutes: 15, severeIdleMinutes: 5 });
    const input = host.querySelector<HTMLInputElement>("[aria-label='動きの無い時間（通常）']")!;
    input.focus();
    for (const text of ["", "2", "20"]) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(input.value).toBe(text);
      expect(useSettingsStore.getState().dormancyPressureSettings).toEqual(before);
    }
    await act(async () => {
      if (finish === "blur") input.blur();
      else input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    const after = { ...before, pressureIdleMinutes: 20 };
    expect(useSettingsStore.getState().dormancyPressureSettings).toEqual(after);
    expect(JSON.parse(localStorage.getItem("mycmux-settings")!).state.dormancyPressureSettings).toEqual(after);
  });

  it("changes between all three modes while keeping custom numbers and the old switch", () => {
    const { setDormancyPressureSettings, setDormancyPressureMode } = useSettingsStore.getState();
    const limits = { memoryPressureMiB: 2300, severeMemoryMiB: 960, panePressureCount: 36,
      severePaneCount: 50, pressureIdleMinutes: 11, severeIdleMinutes: 4 };
    setDormancyPressureSettings(limits);
    for (const mode of ["off", "notify", "auto"] as const) {
      setDormancyPressureMode(mode);
      const saved = JSON.parse(localStorage.getItem("mycmux-settings")!).state;
      expect(saved.dormancyPressureMode).toBe(mode);
      expect(saved.dormancyPressureSettings).toEqual({ ...limits, enabled: mode !== "off" });
    }
  });
  it.each([true, false])("reads an older saved switch (%s) without carrying over auto", async (enabled) => {
    useSettingsStore.getState().setDormancyPressureMode("auto");
    const saved = JSON.parse(localStorage.getItem("mycmux-settings")!);
    delete saved.state.dormancyPressureMode;
    saved.state.dormancyPressureSettings = { enabled, severeIdleMinutes: 4 };
    localStorage.setItem("mycmux-settings", JSON.stringify(saved));
    await useSettingsStore.persist.rehydrate();
    expect(useSettingsStore.getState().dormancyPressureMode).toBeNull();
    expect(useSettingsStore.getState().dormancyPressureSettings)
      .toEqual({ ...DEFAULT_DORMANCY_PRESSURE_SETTINGS, enabled, severeIdleMinutes: 4 });
  });
  it("drops a stale nested choice when loading the saved notification setting", async () => {
    useSettingsStore.getState().setDormancyPressureMode("notify");
    const saved = JSON.parse(localStorage.getItem("mycmux-settings")!);
    saved.state.dormancyPressureSettings.mode = "off";
    localStorage.setItem("mycmux-settings", JSON.stringify(saved));
    await useSettingsStore.persist.rehydrate();
    const settings = useSettingsStore.getState();
    expect(settings.dormancyPressureMode).toBe("notify");
    expect(settings.dormancyPressureSettings).toEqual(DEFAULT_DORMANCY_PRESSURE_SETTINGS);
  });
  it("marks unverified work for human review", async () => {
    useAgentDormancyStore.getState().setProposals([{ sessionId: "pty", resumeSessionId: "sid", agentKind: "claude",
      label: "作業", workspaceName: "調査", lastActivityAt: 100, processStatusAt: 200,
      idleMinutes: 15, stage: "pressure", unknownWork: true }]);
    await act(async () => root.render(<AgentDormancyCandidates />));
    expect(host.textContent).toContain("実行中の処理を確認できません");
  });
  it("requires an explicit click on a named candidate before requesting dormancy", async () => {
    useAgentDormancyStore.getState().setProposals([{ sessionId: "pty", resumeSessionId: "sid", agentKind: "claude",
      label: "提出済みの作業", workspaceName: "調査", lastActivityAt: 100, processStatusAt: 200,
      idleMinutes: 15, stage: "pressure" }]);
    const requested = vi.fn(); window.addEventListener(AGENT_DORMANCY_REVIEW_EVENT, requested);
    try {
      await act(async () => root.render(<AgentDormancyCandidates />));
      expect(host.textContent).toContain("提出済みの作業");
      expect(requested).not.toHaveBeenCalled();
      await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
      expect(requested).toHaveBeenCalledTimes(1);
      expect(useAgentDormancyStore.getState().approvals.pty.resumeSessionId).toBe("sid");
    } finally { window.removeEventListener(AGENT_DORMANCY_REVIEW_EVENT, requested); }
  });
});
