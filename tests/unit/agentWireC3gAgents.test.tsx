// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { TabsAndInputTab } from "../../src/components/settings/tabs/TabsAndInputTab";
import { trialStartEntries } from "../../src/lib/agentWireProduct";

const native = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn<(_event: string, callback: (event: { payload: unknown }) => void) => Promise<() => void>>(async () => () => {}),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: native.invoke, Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: native.listen }));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  native.invoke.mockReset();
});

const boot = (agents: { gemini: boolean; grok: boolean; claude: boolean; "claude-codex"?: boolean }, available = ["codex"]) =>
  ({ runningEnabled: true as const, generation: "boot", agents, available });

it("C3g step 9 lists Codex, Gemini, Grok, Claude and claude-codex with the reason each cannot start", () => {
  const entries = trialStartEntries(boot({ gemini: false, grok: true, claude: false }), true);
  expect(entries.map(entry => entry.agent)).toEqual(["codex", "gemini", "grok", "claude", "claude-codex"]);
  expect(entries.map(entry => entry.label)).toEqual([
    "会話の表示で Codex を始める", "会話の表示で Gemini を始める", "会話の表示で Grok を始める", "会話の表示で Claude を始める",
    "会話の表示で claude-codex を始める",
  ]);
  expect(entries[0]).toMatchObject({ disabled: false });
  expect(entries[0]!.reason).toBeUndefined();
  // Switched off: the setting is the way; switched on without a port in this build: not yet.
  expect(entries[1]).toMatchObject({ disabled: true, reason: expect.stringContaining("設定") });
  expect(entries[1]!.reason).toContain("Gemini");
  expect(entries[2]).toMatchObject({ disabled: true, reason: expect.stringContaining("この版では Grok") });
  expect(entries[3]).toMatchObject({ disabled: true, reason: expect.stringContaining("Claude") });
  // Codex waits for the window to be ready, as before.
  expect(trialStartEntries(boot({ gemini: false, grok: false, claude: false }), false)[0]).toMatchObject({ disabled: true });
  // A port this build has and a switch that is on: it can start once the window is ready.
  const later = trialStartEntries(boot({ gemini: false, grok: true, claude: false }, ["codex", "grok"]), true);
  expect(later[2]).toMatchObject({ disabled: false });
  expect(later[2]!.reason).toBeUndefined();
  // A boot value without switches (an older one) keeps everything but Codex off.
  expect(trialStartEntries({ runningEnabled: true, generation: "boot" }, true).map(entry => entry.disabled))
    .toEqual([false, true, true, true, true]);
});

it("C3g step 9 shows the agents' switches only on an ON boot and writes one for the next boot", async () => {
  const on = {
    runningEnabled: true, nextEnabled: true, readReason: "enabled", generation: "boot", nextRevision: "0",
    agents: { running: { codex: true, gemini: false, grok: true, claude: false },
      next: { gemini: false, grok: true, claude: false }, readReason: "read" },
  };
  native.invoke.mockImplementation(async (name: string, args?: { agent: string; enabled: boolean }) => name === "agent_wire_status"
    ? on
    : { ...on, nextRevision: "1", agents: { ...on.agents, next: { ...on.agents.next, [args!.agent]: args!.enabled } } });
  const element = document.createElement("div");
  const root = createRoot(element);
  try {
    await act(async () => root.render(<TabsAndInputTab />));
    const boxes = Array.from(element.querySelectorAll<HTMLInputElement>("[data-trial-agent-setting]"));
    // claude-codex's key is absent while it is off.
    expect(boxes.map(box => [box.dataset.trialAgentSetting, box.checked]))
      .toEqual([["gemini", false], ["grok", true], ["claude", false], ["claude-codex", false]]);
    expect(element.textContent).toContain("ここでオンにして mycmux を起動し直すと使えます");
    await act(async () => boxes[0]!.click());
    expect(native.invoke.mock.calls).toEqual([
      ["agent_wire_status"], ["agent_wire_set_agent_enabled", { agent: "gemini", enabled: true }],
    ]);
    expect(boxes[0]!.checked).toBe(true);
  } finally {
    await act(async () => root.unmount());
  }
});

it("C3g step 9 keeps the OFF settings screen without the agents' switches", async () => {
  const off = { runningEnabled: false, nextEnabled: false, readReason: "missing", generation: null };
  native.invoke.mockImplementation(async () => off);
  const element = document.createElement("div");
  const root = createRoot(element);
  try {
    await act(async () => root.render(<TabsAndInputTab />));
    expect(element.querySelector("[data-trial-conversation-setting]")).not.toBeNull();
    expect(element.querySelector("[data-trial-agent-settings]")).toBeNull();
    expect(element.textContent).not.toContain("Gemini");
  } finally {
    await act(async () => root.unmount());
  }
});
