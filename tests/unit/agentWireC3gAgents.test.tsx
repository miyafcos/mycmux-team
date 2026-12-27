import { expect, it } from "vitest";
import { trialStartEntries } from "../../src/lib/agentWireProduct";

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
