// @vitest-environment jsdom
// claude-codex speaks Claude's port under its own name and switch. Fake window and notices only; nothing is started.
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { trialStartEntries } from "../../src/lib/agentWireProduct";
import { trialHoldMessage } from "../../src/lib/agentWireLifecycle";
import { trialError } from "../../src/stores/trialConversationStore";
import { acpStatus, agentSaid, bootOf, cleanup, mountConversation, projectionOf, ref, type Mounted } from "./agentWireC3aS6Fixtures";

vi.mock("@tauri-apps/api/core", async original => ({ ...(await original<object>()), invoke: vi.fn(), isTauri: () => false }));
vi.mock("@tauri-apps/api/event", async original => ({ ...(await original<object>()), listen: vi.fn() }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const on = bootOf({
  agents: { gemini: false, grok: false, claude: false, "claude-codex": true }, available: ["codex", "claude", "claude-codex"],
});
const tab = projectionOf("claude-codex", "one");
const draft = "書きかけの原稿";

it("offers claude-codex as its own entry and says why it cannot start", () => {
  const entry = (boot: typeof on) => trialStartEntries(boot, true).find(row => row.agent === "claude-codex")!;
  expect(entry(on)).toEqual({ agent: "claude-codex", label: "会話の表示で claude-codex を始める", disabled: false });
  // Claude's switch is not claude-codex's.
  expect(trialStartEntries(on, true).find(row => row.agent === "claude")!.disabled).toBe(true);
  expect(entry({ ...on, agents: { gemini: false, grok: false, claude: true } }).reason).toContain("claude-codex をオンにして");
  expect(entry({ ...on, claudeCodexLack: "windowsOnly" }).reason).toContain("Windows だけ");
  expect(entry({ ...on, claudeCodexLack: "missing" }).reason).toContain("claude-codex-native.exe");
});

it("words the port's refusals for claude-codex, not for Claude's sign-in or program", () => {
  for (const code of ["trial_login_required", "trial_claude_resume_login", "trial_agent_missing_claude-codex",
    "trial_agent_off_claude-codex", "trial_claude_disconnected", "trial_conversation_stop_unconfirmed_claude-codex"]) {
    const words = trialError(code, "claude-codex");
    expect(words, code).toContain("claude-codex");
    expect(words, code).not.toMatch(/Claude|端末で claude を|trial_/);
  }
  expect(trialError("trial_agent_off_claude-codex")).toContain("claude-codex");
  expect(trialError("trial_claude_update_required", "claude-codex")).toContain("Claude Code を更新");
  expect(trialHoldMessage("trial_conversation_stop_waiting_claude-codex")).toContain("claude-codex の会話が応答中");
});

it("continues a stopped claude-codex conversation like Claude's, and retries an unconfirmed stop only when asked", async () => {
  const first = ref(tab.tabId);
  let phase: "stopped" | "failed" | undefined = "stopped";
  let owner = first;
  let view!: Mounted;
  view = await mountConversation(tab, id => phase ? {
    tabId: id, activity: "stopped", hasHistory: true, draft, recoveryGeneration: first.generation,
    reason: phase === "failed" ? "trial_conversation_stop_unconfirmed_claude-codex" : undefined,
    transcript: [agentSaid("前の返事です。")],
  } : acpStatus(id, { conversation: owner, draft }), {
    boot: on,
    extra: async request => {
      if (request.name === "agent_wire_start") {
        owner = { ...first, generation: "new", subscriptionId: first.subscriptionId + "-new" };
        phase = undefined;
        return { conversation: owner };
      }
      if (request.name === "agent_wire_send") return { turnId: "response" };
    },
  });
  const calls = (name: string) => view.calls().filter(([command]) => command === name).map(([, args]) => args.request);
  const send = view.element.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  expect(view.element.querySelector('textarea[aria-label="claude-codex への入力"]')).not.toBeNull();
  expect(calls("agent_wire_start")).toHaveLength(0);
  expect(send.disabled).toBe(false);
  await act(async () => send.click());
  expect(calls("agent_wire_start")).toMatchObject([{ existingTab: tab.tabId, agent: "claude-codex" }]);
  expect(calls("agent_wire_send")).toMatchObject([{ send: { conversation: owner, text: draft } }]);

  phase = "failed";
  await view.send({ claudeRecovery: { generation: "new", phase: "failed", tabs: [tab.tabId] } } as never);
  expect(view.element.textContent).toContain("claude-codex が止まったことを確認できませんでした");
  const retry = Array.from(view.element.querySelectorAll("button")).find(node => node.textContent === "もう一度止めてから続ける")!;
  await act(async () => retry.click());
  expect(calls("agent_wire_start")).toHaveLength(2);
  expect(calls("agent_wire_start")[1]).toMatchObject({ existingTab: tab.tabId, agent: "claude-codex" });
});
