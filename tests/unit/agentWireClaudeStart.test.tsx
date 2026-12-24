// @vitest-environment jsdom
// Fake window and notices only. The tests never start an agent or read a login.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { TrialConversationSetting } from "../../src/components/settings/tabs/TrialConversationSetting";
import { confirm } from "../../src/lib/appConfirmation";
import { trialStartEntries, trialTabName } from "../../src/lib/agentWireProduct";
import {
  closeTrialConversation, editTrialDraft, openTrialConversation, submitTrialDraft, trialError, useTrialConversationStore,
} from "../../src/stores/trialConversationStore";
import { acpStatus, agentSaid, bootOf, cleanup, mountConversation, native, notice, place, projectionOf, ref } from "./agentWireC3aS6Fixtures";

vi.mock("@tauri-apps/api/core", async original => ({ ...(await original<object>()), invoke: vi.fn(), isTauri: () => false }));
vi.mock("@tauri-apps/api/event", async original => ({ ...(await original<object>()), listen: vi.fn() }));
vi.mock("../../src/lib/appConfirmation", () => ({ confirm: vi.fn() }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const enabled = bootOf({ agents: { gemini: false, grok: false, claude: true }, available: ["codex", "claude"] });
const tab = projectionOf("claude", "claude-tab");

it.each([false, true])("keeps the Claude setting off until chosen for the next boot (global switch %s)", async runningEnabled => {
  const switches = { gemini: false, grok: true, claude: false };
  const status = { runningEnabled, nextEnabled: runningEnabled, nextRevision: "0",
    agents: { running: { ...switches, codex: true }, next: switches, readReason: "read" } };
  native.listen.mockResolvedValue(() => {});
  native.invoke.mockImplementation((async (name: string) => name === "agent_wire_status" ? status : {
    ...status, nextRevision: "1", agents: { ...status.agents, next: { ...switches, claude: true } },
  }) as never);
  const element = document.createElement("div");
  const root = createRoot(element);
  try {
    await act(async () => root.render(<TrialConversationSetting />));
    const choice = element.querySelector<HTMLInputElement>('[data-trial-agent-setting="claude"]');
    if (!runningEnabled) {
      expect(choice).toBeNull();
      expect(element.textContent).not.toContain("Claude");
      expect(native.invoke.mock.calls).toEqual([["agent_wire_status"]]);
      return;
    }
    expect(choice?.checked).toBe(false);
    await act(async () => choice!.click());
    expect(native.invoke.mock.calls).toEqual([
      ["agent_wire_status"], ["agent_wire_set_agent_enabled", { agent: "claude", enabled: true }],
    ]);
    expect(choice?.checked).toBe(true);
    expect(choice?.closest("label")?.textContent).toContain("現在はオフ");
  } finally {
    await act(async () => root.unmount());
  }
});

it.each(["global", "individual", "port", "cli"] as const)("does not start or probe Claude when blocked by %s", async block => {
  const boot = block === "global" ? undefined
    : block === "individual" ? { ...enabled, agents: { gemini: false, grok: false, claude: false } }
    : block === "port" ? { ...enabled, available: ["codex"] }
    : { ...enabled, agentCli: { claude: false } };
  if (boot) window.__MYCMUX_AGENT_WIRE_BOOT__ = boot;
  window.__MYCMUX_AGENT_WIRE_DOCUMENT__ = "fixture-proof";
  useTrialConversationStore.setState({ ready: true });
  const item = trialStartEntries(boot, true).find(row => row.agent === "claude");
  expect(item?.disabled).toBe(true);
  expect(item?.reason).toContain("Claude");
  await openTrialConversation(place, undefined, "claude");
  expect(native.invoke).not.toHaveBeenCalled();
});

it("starts Claude without a boot-time CLI probe, sends once, shows its reply and closes the same tab", async () => {
  expect(trialStartEntries(enabled, true).find(item => item.agent === "claude")).toMatchObject({
    label: "会話の表示で Claude を始める", disabled: false,
  });
  expect(trialTabName([tab], tab)).toBe("Claude");
  expect(trialStartEntries(enabled, true, true).find(item => item.agent === "claude")).toMatchObject({
    disabled: true, reason: "会話の表示は既定のアカウントだけで動きます。",
  });
  const text = "次の行\nまで送ります。";
  let draft = text;
  const view = await mountConversation(tab, id => acpStatus(id, { draft }), {
    boot: enabled,
    extra: request => {
      if (request.name === "agent_wire_start") return { tabId: tab.tabId, conversation: ref(tab.tabId) };
      if (request.name === "agent_wire_send") {
        draft = "";
        return { turnId: "turn" };
      }
      if (request.name === "agent_wire_close") {
        const done = request.action === "confirm" || request.action === "finalize";
        return { operation: "close", phase: done ? "complete" : "confirm", targets: [], trialTabs: [tab.tabId],
          trialTargets: [{ ...tab, result: done ? "stopped" : "untouched", error: null }] };
      }
    },
  });
  const calls = (kind: string) => view.calls().filter(([name]) => name === kind).map(([, args]) => args.request);
  await act(async () => { await openTrialConversation(place, undefined, "claude"); });
  expect(calls("agent_wire_start")).toMatchObject([{ agent: "claude", place }]);
  const input = view.element.querySelector<HTMLTextAreaElement>('textarea[aria-label="Claude への入力"]')!;
  const send = view.element.querySelector<HTMLButtonElement>(".trial-conversation__reply button[type=submit]")!;
  expect(input.value).toBe(text);
  expect(send.disabled).toBe(false);
  await act(async () => send.click());
  expect(calls("agent_wire_send")).toMatchObject([{ send: { conversation: ref(tab.tabId), text } }]);
  expect(input.value).toBe("");
  await view.send(notice(tab.tabId, 11, { kind: "turnStarted" }, "turn"));
  await view.send(notice(tab.tabId, 12, { kind: "messageCompleted", itemId: "reply", role: "assistant", text: "受け取りました。" }, "turn"));
  await view.send(notice(tab.tabId, 13, { kind: "turnCompleted", status: "completed" }, "turn"));
  expect(view.element.querySelector('[data-trial-role="assistant"]')?.textContent).toContain("受け取りました。");
  expect(calls("agent_wire_history")).toHaveLength(0);
  vi.mocked(confirm).mockResolvedValueOnce(true);
  await act(async () => { await closeTrialConversation(tab); });
  expect(vi.mocked(confirm).mock.calls[0]?.[0]).toBe("Claude のタブを閉じますか？");
  expect(calls("agent_wire_close")[0]).toMatchObject({ scope: { kind: "trialTab", tabId: tab.tabId, allocation: tab.allocation } });
  expect(calls("agent_wire_close").map(req => req.action)).toEqual(["prepare", "observe", "confirm", "finalize"]);
});

it("keeps a multibyte Claude draft intact above 256 KiB and admits exactly the byte limit", async () => {
  const fits = "あ".repeat(Math.floor(256 * 1024 / 3)) + "a";
  const tooLong = fits + "b";
  const view = await mountConversation(tab, id => acpStatus(id, { draft: tooLong }), { boot: enabled });
  const input = view.element.querySelector<HTMLTextAreaElement>('textarea[aria-label="Claude への入力"]')!;
  const send = view.element.querySelector<HTMLButtonElement>(".trial-conversation__reply button[type=submit]")!;
  expect(input.value).toBe(tooLong);
  expect(view.element.textContent).toContain("256 KiB");
  expect(send.disabled).toBe(true);
  await act(async () => { await submitTrialDraft(tab.tabId); });
  expect(view.calls().some(([name]) => name === "agent_wire_send")).toBe(false);
  act(() => editTrialDraft(tab.tabId, fits));
  expect(send.disabled).toBe(false);
  expect(view.element.textContent).not.toContain("256 KiB");
  await act(async () => send.click());
  expect(view.calls().filter(([name]) => name === "agent_wire_send").map(([, args]) => args.request))
    .toMatchObject([{ send: { text: fits } }]);
});

it("displays Claude's saved transcript and unknown version without fetching a Codex history", async () => {
  const view = await mountConversation(tab, id => ({ ...acpStatus(id, {
    transcript: [agentSaid("保存した返事です。")], verifiedVersion: false, versionUnverified: "unknown",
  }), resumed: true }), { boot: enabled });
  expect(view.element.textContent).toContain("保存した返事です。");
  expect(view.element.querySelector("[data-trial-version-note]")?.textContent).toContain("Claude");
  expect(view.calls().some(([name]) => name === "agent_wire_history")).toBe(false);
});

it("keeps the current turn closed to additions if Claude did not advertise steering", async () => {
  const view = await mountConversation(tab, id => acpStatus(id, {
    activity: "turning", activeTurnId: "turn", steer: undefined, draft: "続けてください。",
  }), { boot: enabled });
  expect(view.element.querySelector<HTMLButtonElement>(".trial-conversation__reply button[type=submit]")?.disabled).toBe(true);
  await act(async () => { await submitTrialDraft(tab.tabId); });
  expect(view.calls().some(([name]) => name === "agent_wire_steer")).toBe(false);
});

it.each(["trial_login_required", "trial_agent_missing_claude", "trial_claude_update_required",
  "trial_native_cli_not_open", "trial_cli_version_unverified"])("explains %s in Claude's own terms", code => {
  const words = trialError(code, "claude");
  expect(words).toContain("Claude");
  expect(words).not.toMatch(/Codex|Claude Code|trial_/);
});

it("keeps the fourth port off until the Claude switch is on, without a CLI lookup or start", async () => {
  const available = ["codex", "gemini", "grok", "claude"];
  const off = bootOf({
    agents: { gemini: true, grok: true, claude: false }, available,
    agentCli: { gemini: true, grok: true, get claude(): boolean { throw new Error("queried the disabled CLI"); } },
  });
  const entries = trialStartEntries(off, true);
  expect(entries.map(entry => entry.agent)).toEqual([...available, "claude-codex"]);
  expect(entries.map(entry => entry.disabled)).toEqual([false, false, false, true, true]);
  expect(entries[3]!.reason).toBe("設定の「会話の表示で使うエージェント」で Claude をオンにして、mycmux を起動し直すと使えます。");
  window.__MYCMUX_AGENT_WIRE_BOOT__ = off;
  window.__MYCMUX_AGENT_WIRE_DOCUMENT__ = "fixture-proof";
  useTrialConversationStore.setState({ ready: true });
  await openTrialConversation(place, undefined, "claude");
  expect(native.invoke).not.toHaveBeenCalled();

  const enabled = bootOf({
    agents: { gemini: true, grok: true, claude: true }, available, agentCli: { gemini: true, grok: true },
  });
  expect(trialStartEntries(enabled, true).map(entry => entry.disabled)).toEqual([false, false, false, false, true]);
  expect(trialStartEntries(enabled, false).map(entry => entry.disabled)).toEqual([true, true, true, true, true]);
});
