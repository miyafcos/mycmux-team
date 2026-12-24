// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ memory: vi.fn() }));
vi.mock("../../src/lib/ipc", async (original) => ({
  ...await original<typeof import("../../src/lib/ipc")>(), getAvailableMemoryMiB: mocks.memory,
}));
vi.mock("../../src/lib/autonomyBridge", () => ({
  autonomyGetSettings: async () => ({ autoAdvance: true, attentionCards: true }),
  autonomySetSettings: async () => ({ autoAdvance: true, attentionCards: true }),
}));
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
  useSettingsStore.setState({ dormancyPressureSettings: { ...DEFAULT_DORMANCY_PRESSURE_SETTINGS } });
  useAgentDormancyStore.setState({ sampled: false, proposals: [], approvals: {} });
  mocks.memory.mockResolvedValue(null);
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove();
  useSettingsStore.setState(previousSettings);
  useAgentDormancyStore.setState({ sampled: false, proposals: [], approvals: {} });
  vi.unstubAllGlobals();
});

it.each([7, 10])("shows the saved check interval for a custom watch setting", async (minutes) => {
  useSettingsStore.setState({
    dispatchWatchdogEnabled: true,
    dispatchWatchdogIntervalMinutes: minutes,
    dispatchStallMinutes: 49,
  });
  await act(async () => root.render(<AutomationTab />));
  const selected = host.querySelector<HTMLInputElement>("input[name='watchdog-sensitivity']:checked");
  const label = selected?.closest("label")?.textContent;
  expect(label).toContain(`現在は${minutes}分ごとに確認（作業記録が止まったとみる目安は49分）`);
  expect(label).not.toContain("49分続くと通知");
  const standard = Array.from(host.querySelectorAll("label")).find(row => row.textContent?.includes("標準"));
  expect(standard?.textContent).toContain("10分ごとに確認（作業記録が止まったとみる目安は45分）");
});

describe("pressure dormancy settings and review", () => {
  it("says that claude-codex, Grok and Gemini sessions are not stopped", async () => {
    await act(async () => root.render(<AutomationTab />));
    expect(host.textContent).toContain("claude-codex・Grok・Gemini などほかの種類のセッションは休止しません。");
    for (const agentKind of ["claude-codex", "grok", "antigravity"] as const) {
      expect(resolveDormantResumeIdentity({ id: "tab", sessionId: "pty", agentKind, agentSessionId: "saved" } as PaneTab)).toBeNull();
    }
  });
  it("shows the time-only fallback when memory cannot be measured", async () => {
    await act(async () => root.render(<AutomationTab />));
    expect(host.textContent).toContain("空きメモリを確認できないため、休止するかどうかは通常の待機時間で判断します。");
    expect(host.querySelector<HTMLInputElement>("[aria-label='空きメモリ（通常・MiB）']")?.value).toBe("2048");
    expect(host.querySelector<HTMLInputElement>("[aria-label='全タブ数（早め・個）']")?.value).toBe("60");
  });
  it("shows the current memory measurement", async () => {
    mocks.memory.mockResolvedValue(2300);
    await act(async () => root.render(<AutomationTab />));
    expect(host.textContent).toContain("現在の空きメモリ: 2300 MiB");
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
