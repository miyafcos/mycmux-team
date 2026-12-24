// @vitest-environment jsdom
// A synthetic previous home. Only the clipboard mock sees the commands. Nothing is run.
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  editTrialDraft, openTrialConversation, selectTrialTab, selectedTrialPaneTab, submitTrialDraft, trialError, useTrialConversationStore,
} from "../../src/stores/trialConversationStore";
import { cleanup, mountConversation, projectionOf, type Mounted } from "./agentWireC3aS6Fixtures";

vi.mock("@tauri-apps/api/core", async original => ({ ...(await original<object>()), invoke: vi.fn(), isTauri: () => false }));
vi.mock("@tauri-apps/api/event", async original => ({ ...(await original<object>()), listen: vi.fn() }));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const writeText = vi.fn(async (_line: string) => {});
function choosePlatform(platform: string) {
  vi.stubGlobal("navigator", { platform, userAgent: navigator.userAgent, clipboard: { writeText } });
}
beforeEach(() => {
  writeText.mockReset().mockResolvedValue(undefined);
  choosePlatform("Linux x86_64");
});
afterEach(async () => { await cleanup(); vi.unstubAllGlobals(); });

const threadId = "11111111-2222-4333-8444-555555555555";
const home = "/sample/前の 場所/one's \"$HOME\" + $(sample) `name`/codex-home";
const explanation = "前の版の mycmux で始めた会話なので、ここでは続けられません";
const signIn = "Codex にログインしていません。端末で codex を開いてログインしてから、もう一度試してください。";
const draft = "前の会話に残した下書き";
type Previous = { home?: string; threadId?: string };

const button = (view: Mounted, part: string) => Array.from(view.element.querySelectorAll("button"))
  .find(node => (node.getAttribute("aria-label") ?? node.textContent ?? "").includes(part));
const startedOrSent = (view: Mounted) => view.calls().filter(([name]) =>
  name === "agent_wire_start" || name === "agent_wire_send" || name === "agent_wire_steer");

async function setup(legacyCodex?: Previous, placement: "pane" | "dashboard" = "pane") {
  const tab = { ...projectionOf("codex", "previous-tab"), activity: "stopped" as const };
  const view = await mountConversation(tab, () => ({
    tabId: tab.tabId, activity: "stopped", draft, hasHistory: true, ...(legacyCodex ? { legacyCodex } : {}),
  }), { placement, extra: request => {
    if (request.name === "agent_wire_history") {
      const row = { type: "response_item", payload: {
        type: "message", role: "assistant", content: "保存された以前の返答",
      } };
      const end = String(new TextEncoder().encode(JSON.stringify(row) + "\n").length);
      const boundary = { subscriptionId: "previous-read", liveAfter: "0", fixedEnd: end };
      return { pending: false, lease: "previous-lease", boundary,
        page: { boundary, start: "0", next: end, records: [{ start: "0", end, row }] } };
    }
    if (request.name === "agent_wire_start") return { tabId: tab.tabId, reason: "trial_login_required" };
  } });
  act(() => selectTrialTab(tab.place, tab.tabId));
  return { tab, view };
}

it.each(["pane", "dashboard"] as const)("keeps a previous Codex conversation readable and its draft intact in the %s", async placement => {
  const { view } = await setup({ home, threadId }, placement);
  const reads = view.calls().filter(([name]) => name === "agent_wire_history");
  expect(reads).toHaveLength(1);
  expect(reads[0]![1].request.position).toBeUndefined();
  expect(reads[0]![1].request).not.toHaveProperty("limit");
  expect(view.element.textContent).not.toMatch(/保存された履歴を読む|前の会話を読む|もう一度読む/);
  expect(view.element.textContent).toContain("保存された以前の返答");
  expect(view.element.textContent).toContain(explanation);
  expect(button(view, "会話を続ける")?.disabled ?? true).toBe(true);
  expect(view.element.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled ?? true).toBe(true);
  const field = view.element.querySelector("textarea")!;
  expect(field.value).toBe(draft);
  expect(field.readOnly).toBe(true);
  expect(writeText).not.toHaveBeenCalled();
  expect(startedOrSent(view)).toEqual([]);
});

it("refuses a direct resume or send on the old store path even after an account switch", async () => {
  const { view, tab } = await setup({ home, threadId });
  expect(view.element.textContent).toContain("保存された以前の返答");
  await view.send({ accountChanged: { agent: "codex", uncertain: false } } as never);
  act(() => editTrialDraft(tab.tabId, "書き換えない"));
  await act(async () => { await submitTrialDraft(tab.tabId); await openTrialConversation(tab.place, tab.tabId); });
  expect(startedOrSent(view)).toEqual([]);
  expect(selectedTrialPaneTab(tab.place)?.tabId).toBe(tab.tabId);
  expect(useTrialConversationStore.getState().entries[tab.tabId]?.draft).toBe(draft);
  expect(view.element.textContent).toContain(explanation);
  expect(view.element.textContent).toContain("保存された以前の返答");
});

it.each(["Win32", "MacIntel", "Linux x86_64"])("offers one command for %s and the original thread, only on demand", async platform => {
  choosePlatform(platform);
  const { view } = await setup({ home, threadId });
  expect(view.element.textContent).toContain("端末で続けるには、コマンドをコピーして端末に貼り付けてください。");
  const controls = Array.from(view.element.querySelectorAll("button")).filter(node => node.textContent?.includes("コピー"));
  expect(controls.map(node => node.textContent)).toEqual(["コマンドをコピー"]);
  expect(controls[0]!.disabled).toBe(false);
  expect(writeText).not.toHaveBeenCalled();
  await act(async () => controls[0]!.click());
  expect(writeText).toHaveBeenCalledTimes(1);
  const line = writeText.mock.calls[0]![0];
  expect(line).not.toMatch(/[\r\n\x00]/);
  expect(line).toContain("codex resume " + threadId);
  expect(line).not.toContain("previous-tab");
  expect(line).not.toContain("codex login");
  if (platform === "Win32") {
    // The PowerShell line restores the caller's previous environment value even if resume throws.
    expect(line).toContain("'" + home.replaceAll("'", "''") + "'");
    expect(line).toMatch(/^&\s*\{\s*(\$\w+)\s*=\s*\$env:CODEX_HOME\s*;\s*try\s*\{\s*\$env:CODEX_HOME\s*=.*;\s*codex resume [\da-f-]+\s*\}\s*finally\s*\{\s*\$env:CODEX_HOME\s*=\s*\1\s*\}\s*\}$/i);
  } else {
    // A POSIX assignment before the command only applies to the child.
    expect(line).toBe("CODEX_HOME='" + home.replaceAll("'", "'\\''") + "' codex resume " + threadId);
  }
  expect(startedOrSent(view)).toEqual([]);
});

it("keeps Windows paths with typographic apostrophes literal in PowerShell", async () => {
  choosePlatform("Win32");
  const { view } = await setup({ home: "C:\\sample\\one\u2019s $path\\codex-home", threadId });
  await act(async () => button(view, "コマンドをコピー")!.click());
  expect(writeText.mock.calls[0]![0]).toContain("'C:\\sample\\one' + [char]8217 + 's $path\\codex-home'");
});

it("reports a clipboard failure without showing the path or running the command", async () => {
  const { view } = await setup({ home, threadId });
  writeText.mockRejectedValueOnce(new Error(home));
  await act(async () => button(view, "コマンドをコピー")!.click());
  expect(view.element.textContent).toContain("コピーできませんでした");
  expect(view.element.textContent).not.toContain(home);
  expect(startedOrSent(view)).toEqual([]);
});

it.each([
  { home: "relative/path", threadId }, { home: home + "\rnext", threadId }, { home: home + "\0", threadId },
  {}, { home }, { threadId }, { home: " ", threadId }, { home: home + "\nnext", threadId },
  { home, threadId: "not-a-uuid" }, { home, threadId: "00000000-0000-0000-0000-000000000000" },
  { home, threadId: threadId + "; sample" }, { home, threadId: threadId + "\n" },
] satisfies Previous[])("offers no command for incomplete or unsafe metadata %# and stays read-only", async metadata => {
  const { tab, view } = await setup(metadata);
  expect(view.element.textContent).toContain(explanation);
  expect(button(view, "PowerShell")).toBeUndefined();
  expect(button(view, "POSIX")).toBeUndefined();
  expect(button(view, "コマンドをコピー")).toBeUndefined();
  await act(async () => { await openTrialConversation(tab.place, tab.tabId); });
  expect(startedOrSent(view)).toEqual([]);
  expect(writeText).not.toHaveBeenCalled();
});

it("keeps a current conversation resumable and asks a signed-out person to open codex in a terminal", async () => {
  const { view } = await setup();
  expect(view.element.textContent).not.toContain(explanation);
  expect(button(view, "PowerShell")).toBeUndefined();
  expect(button(view, "POSIX")).toBeUndefined();
  expect(button(view, "コマンドをコピー")).toBeUndefined();
  const resume = button(view, "会話を続ける")!;
  expect(resume.disabled).toBe(false);
  await act(async () => resume.click());
  expect(startedOrSent(view)).toHaveLength(1);
  expect(view.element.textContent).toContain(signIn);
  expect(view.element.textContent).not.toMatch(/codex login|CODEX_HOME|会話の表示用の保存先|既定の Codex/);
  expect(view.element.querySelector("textarea")?.value).toBe(draft);
});

it("does not display the dedicated login instructions or compare accounts, including on older failure codes", () => {
  expect(trialError("trial_login_required", "codex")).toContain(signIn);
  for (const code of ["trial_home_login_required", "trial_account_mismatch", "trial_account_unverified"]) {
    expect(trialError(code, "codex")).not.toMatch(/codex login|CODEX_HOME|会話の表示用の保存先|既定の Codex|アカウントが違います/);
  }
});
