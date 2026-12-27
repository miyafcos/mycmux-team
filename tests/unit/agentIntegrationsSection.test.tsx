// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentHooksStatus, HookInstallState, HookProvider, RepairReason } from "../../src/lib/agentHooksApi";
const api = vi.hoisted(() => ({ agentHooksStatus: vi.fn(), agentHooksSet: vi.fn() }));
vi.mock("../../src/lib/agentHooksApi", () => api);
const tauri = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => tauri);
import { AgentIntegrationsSection } from "../../src/components/settings/tabs/AgentIntegrationsSection";

let container: HTMLDivElement;
let root: Root;
function status(state: HookInstallState = { state: "installed" }): AgentHooksStatus {
  return { version: 2, providers: [
    { provider: "claude", enabled: state.state !== "disabled", ...state },
    { provider: "codex", enabled: false, state: "disabled" },
    { provider: "grok", enabled: false, state: "disabled" },
  ] };
}
beforeEach(() => {
  vi.resetAllMocks();
  api.agentHooksStatus.mockResolvedValue(status());
  api.agentHooksSet.mockResolvedValue(status({ state: "disabled" }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });
async function render(value = status()) {
  api.agentHooksStatus.mockResolvedValue(value);
  await act(async () => root.render(
    <AgentIntegrationsSection>{control => <>{control("claude")}{control("codex")}{control("grok")}</>}</AgentIntegrationsSection>,
  ));
}
function row() { return container.querySelector('[role="group"][aria-label="Claude Code"]')!; }
function button(label: string, scope: ParentNode = row()) {
  return Array.from(scope.querySelectorAll("button")).find((element) => element.textContent === label);
}
async function toggle() {
  await act(async () => row().querySelector<HTMLButtonElement>('[role="switch"]')!.click());
}
async function click(label: string, scope?: ParentNode) {
  expect(button(label, scope)).toBeDefined();
  await act(async () => button(label, scope)!.click());
}
describe("Agent integrations settings", () => {
  it.each([
    [{ state: "installed" }, "入っています", null],
    [{ state: "disabled" }, "外しています", "入れる"],
    [{ state: "unavailable" }, "使えません", "入れる"],
    [{ state: "needs-repair", reason: "duplicate" }, "状態を知らせる設定が重なっています", "直す"],
  ] as const)("renders %s and its action", async (state, label, action) => {
    await render(status(state));
    expect(row().querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe(String(state.state !== "disabled"));
    if (state.state === "needs-repair" || state.state === "unavailable") expect(row().textContent).toContain(label);
    expect(Boolean(button("入れる"))).toBe(state.state === "unavailable");
    expect(Boolean(button("直す"))).toBe(action === "直す");
    expect(row().querySelector<HTMLButtonElement>('[role="switch"]')?.disabled).toBe(false);
    expect(api.agentHooksSet).not.toHaveBeenCalled();
    expect(container.querySelector('[role="group"][aria-label="Codex"]')).not.toBeNull();
    expect(container.querySelector('[role="group"][aria-label="Grok"]')).not.toBeNull();
  });
  it("says that Grok reports nothing until the folder is trusted", async () => {
    await render();
    expect(container.textContent).not.toContain("フォルダを信頼するか");
    act(() => root.unmount());
    root = createRoot(container);
    const next = status();
    next.providers[2] = { provider: "grok", enabled: true, state: "installed" };
    await render(next);
    expect(container.querySelector('[role="group"][aria-label="Grok"]')!.textContent).toContain("Grok のタブに出る、フォルダを信頼するかの確認に答えるまで、状態は出ません");
  });
  it.each([
    ["duplicate", "状態を知らせる設定が重なっています"],
    ["missing", "状態を知らせる設定が足りません"],
    ["helper-path", "状態を知らせる設定のつなぎ先が違います"],
    ["untrusted", "Codex で状態を知らせる設定をまだ許可していません"],
    ["unknown-shape", "設定ファイルの形式が分からず、状態を知らせる設定を変えていません"],
  ] as [RepairReason, string][])("renders the %s reason", async (reason, message) => {
    await render(status({ state: "needs-repair", reason }));
    expect(row().textContent).toContain(message);
    expect(row().textContent).not.toContain("直す必要があります");
    expect(row().textContent).not.toContain(" hook ");
  });
  it.each(["sample-home/.claude/settings.json", "sample-home/.claude-codex/config/settings.json"])(
    "keeps the unreadable path visible across both successful changes: %s", async file => {
      const enabled = status();
      const disabled = status({ state: "disabled" });
      enabled.providers[0].file = file;
      disabled.providers[0].file = file;
      api.agentHooksSet.mockResolvedValueOnce(enabled).mockResolvedValueOnce(disabled);
      await render(disabled);
      const checkWarning = () => {
        expect(row().textContent).toContain(file);
        expect(row().textContent?.split("連携が残っているかを確かめられません")).toHaveLength(2);
      };
      checkWarning();
      await toggle();
      checkWarning();
      await toggle();
      await click("外す", container);
      checkWarning();
      expect(api.agentHooksSet.mock.calls).toEqual([["claude", true], ["claude", false]]);
    },
  );
  it("names the settings file that has to be fixed", async () => {
    const value = status({ state: "needs-repair", reason: "unknown-shape" });
    value.providers[0].file = "sample-home/.claude-codex/config/settings.json";
    await render(value);
    expect(row().textContent).toContain("sample-home/.claude-codex/config/settings.json");
  });
  it.each([
    [{ state: "disabled" }, "入れる"],
    [{ state: "needs-repair", reason: "missing" }, "直す"],
  ] as const)("enables or repairs the selected provider", async (state, label) => {
    await render(status(state));
    api.agentHooksSet.mockResolvedValue(status());
    if (label === "入れる") await toggle();
    else await click(label);
    expect(api.agentHooksSet).toHaveBeenCalledExactlyOnceWith("claude", true);
    expect(row().querySelector('[role="switch"][aria-checked="true"]')).not.toBeNull();
  });
  it("confirms disable once, supports cancel, and sends only the selected provider", async () => {
    await render();
    await toggle();
    const text = "Claude Code の設定ファイルから、mycmux に状態を知らせる設定を外します。ほかの設定はそのまま残ります。";
    expect(container.textContent).toContain(text);
    expect(api.agentHooksSet).not.toHaveBeenCalled();
    await click("やめる", container);
    expect(container.textContent).not.toContain(text);
    await toggle();
    const confirm = container.querySelector(`[role="group"][aria-label="${text}"]`)!;
    await click("外す", confirm);
    expect(api.agentHooksSet).toHaveBeenCalledExactlyOnceWith("claude", false);
    expect(container.textContent).not.toContain(text);
    expect(row().querySelector('[role="switch"][aria-checked="false"]')).not.toBeNull();
  });
  it("serializes actions while busy and shows the returned state", async () => {
    let finish!: (value: AgentHooksStatus) => void;
    api.agentHooksSet.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    await render(status({ state: "disabled" }));
    await toggle();
    expect(container.textContent).toContain("変更中…");
    expect(Array.from(container.querySelectorAll("button")).every((element) => element.disabled)).toBe(true);
    await toggle();
    expect(api.agentHooksSet).toHaveBeenCalledTimes(1);
    await act(async () => finish(status()));
    expect(row().querySelector('[role="switch"][aria-checked="true"]')).not.toBeNull();
  });
  it("shows loading, a localized failure and a retry", async () => {
    let fail!: (reason: Error) => void;
    api.agentHooksStatus.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    await render();
    expect(container.textContent).toContain("確認中…");
    await act(async () => fail(new Error("read failed")));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("状態を確認できませんでした。");
    await click("再確認", container);
    expect(row().querySelector('[role="switch"][aria-checked="true"]')).not.toBeNull();
  });
  it("offers nothing to change in a trial, which runs on the everyday app's hooks", async () => {
    tauri.invoke.mockResolvedValue("preview");
    await render(status({ state: "needs-repair", reason: "helper-path" }));
    expect(tauri.invoke).toHaveBeenCalledWith("get_test_profile");
    expect(container.textContent).toContain("試用版では変えられません");
    expect(container.textContent).not.toContain("つなぎ先が違います");
    expect(container.querySelector('[role="switch"]')).toBeNull();
    expect(button("直す", container)).toBeUndefined();
  });
  it.each(["入れる", "外す"])("shows the profile refusal for %s without suggesting a retry", async (action) => {
    await render(action === "入れる" ? status({ state: "disabled" }) : status());
    api.agentHooksSet.mockRejectedValue("試用版では変えられません");
    await toggle();
    if (action === "外す") {
      expect(api.agentHooksSet).not.toHaveBeenCalled();
      await click("外す");
    }
    expect(api.agentHooksSet).toHaveBeenCalledExactlyOnceWith("claude", action === "入れる");
    expect(row().querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe(String(action === "外す"));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("試用版では変えられません");
    expect(container.textContent).not.toContain("もう一度お試しください");
    expect(api.agentHooksStatus).toHaveBeenCalledTimes(1);
  });
  it("refreshes after a failed update without hiding the error", async () => {
    await render(status({ state: "disabled" }));
    api.agentHooksSet.mockRejectedValue(new Error("write failed"));
    api.agentHooksStatus.mockResolvedValue(status({ state: "needs-repair", reason: "unknown-shape" }));
    await toggle();
    expect(api.agentHooksStatus).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("変更できませんでした。");
    expect(row().textContent).toContain("状態を知らせる設定を変えていません");
  });
});

describe("Codex hook trust guidance", () => {
  const states: HookInstallState[] = [
    { state: "installed" },
    { state: "disabled" },
    { state: "unavailable" },
    ...(["duplicate", "missing", "helper-path", "untrusted", "unknown-shape"] as const)
      .map((reason): HookInstallState => ({ state: "needs-repair", reason })),
  ];
  const providers: HookProvider[] = ["claude", "codex", "grok"];
  it.each(providers.flatMap((provider) => states.map((state) => ({ provider, state }))))(
    "limits reapproval instructions to Codex untrusted: $provider $state",
    async ({ provider, state }) => {
      const value: AgentHooksStatus = { version: 2, providers: [
        { provider, enabled: state.state !== "disabled", ...state },
      ] };
      await render(value);
      const needsTrust = provider === "codex" && state.state === "needs-repair" && state.reason === "untrusted";
      if (needsTrust) {
        const codex = container.querySelector('[role="group"][aria-label="Codex"]')!;
        expect(codex.textContent).toContain("Codex で状態を知らせる設定をまだ許可していません");
        expect(codex.textContent).toContain("Codex の入力欄に /hooks と入力し、mycmux に状態を知らせる設定を確認して許可してください。許可したら Codex のタブを開き直してください。");
      } else {
        expect(container.textContent).not.toContain("/hooks");
      }
      const group = container.querySelector(`[role="group"][aria-label="${{ claude: "Claude Code", codex: "Codex", grok: "Grok" }[provider]}"]`)!;
      const untrusted = state.state === "needs-repair" && state.reason === "untrusted";
      expect(Boolean(button("直す", group))).toBe(state.state === "needs-repair" && !untrusted);
      expect(group.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe(String(state.state !== "disabled"));
      expect(Boolean(button("入れる", group))).toBe(state.state === "unavailable");
      expect(api.agentHooksSet).not.toHaveBeenCalled();
    },
  );
});
