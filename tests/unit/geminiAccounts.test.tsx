// @vitest-environment jsdom
import { act } from "react";
import { invoke } from "@tauri-apps/api/core";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 設定 → アカウント・使用量 の Gemini の欄。Only the Tauri boundary is mocked.
const ipc = vi.hoisted(() => ({ gemini: null as unknown, switchFails: false }));
vi.mock("../../src/lib/appConfirmation", () => ({ cancelAppConfirmations: vi.fn(() => false), confirm: vi.fn(async () => true) }));
vi.mock("@tauri-apps/plugin-shell", () => ({ open: vi.fn(async () => {}) }));
vi.mock("@tauri-apps/api/path", () => ({ homeDir: vi.fn(async () => "C:\\Users\\test") }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (command: string, args?: { profileId?: string; label?: string }) => {
    if (command === "list_gemini_accounts") return structuredClone(ipc.gemini);
    if (command === "rename_gemini_account") {
      const profile = (ipc.gemini as { profiles: { id: string; label: string }[] }).profiles.find(found => found.id === args?.profileId)!;
      profile.label = args!.label!;
      return profile;
    }
    if (command === "switch_gemini_account") {
      if (ipc.switchFails) throw "cli_account.error.gemini_identity_invalid";
      const accounts = ipc.gemini as { profiles: { id: string }[]; live: { matched_profile_id: string | null } };
      accounts.live.matched_profile_id = args?.profileId ?? null;
      return { profile: accounts.profiles.find(profile => profile.id === args?.profileId), backup_dir: "C:\\backup\\x" };
    }
    if (command === "list_cli_accounts") return null;
    if (command === "list_cli_account_homes" || command === "crsm_list_sessions" || command === "get_cli_launch_tokens") return [];
    return null;
  }),
  Channel: class {},
}));

import { geminiSignedOut } from "./fixtures/geminiSignedOut";
import { UsageTab } from "../../src/components/settings/tabs/UsageTab";
import { confirm } from "../../src/lib/appConfirmation";
import { SWITCHABLE_PROVIDERS } from "../../src/lib/cliAccounts";
import { countAgyTabs, geminiSwitchWarningText } from "../../src/lib/geminiAccounts";
import { __resetGeminiAccountStoreForTests } from "../../src/stores/geminiAccountStore";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { __resetUsageStoreForTests, useUsageStore } from "../../src/stores/usageStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";

function accounts() {
  const profile = (id: string, email: string) => ({
    id, label: email, email, identity_key: email, captured_at: "2026-12-02T00:00:00Z", last_switched_at: null,
  });
  return {
    profiles: [profile("gemini-a", "user-a@example.test"), profile("gemini-b", "user-b@example.test")],
    live: { present: true, email: "user-a@example.test", matched_profile_id: "gemini-a", error: null },
    supported: true,
  };
}

let host: HTMLDivElement;
let root: Root;

async function render() {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(<UsageTab />));
  await act(async () => {});
}

function gemini(): HTMLElement {
  return host.querySelector<HTMLElement>('section[aria-label="Gemini"]')!;
}

function button(scope: Element, text: string): HTMLButtonElement | undefined {
  return [...scope.querySelectorAll<HTMLButtonElement>("button")].find(found => found.textContent === text);
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  Element.prototype.scrollIntoView = () => {};
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  ipc.gemini = accounts();
  ipc.switchFails = false;
  __resetGeminiAccountStoreForTests();
  __resetUsageStoreForTests();
  useWorkspaceListStore.setState({ workspaces: [], activeWorkspaceId: null, lastActivePaneByWorkspace: {} });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("Gemini accounts in settings", () => {
  it("attaches the live limits once and keeps switching manual", async () => {
    await render();
    const limit = (key: string, pct: number) => ({ key, window: { pct, resets_at: "" } });
    await act(async () => useUsageStore.setState({ accounts: [{
      ...geminiSignedOut, email: "user-a@example.test", needs_relogin: false, state: "ok", error_code: null,
      model_windows: [limit("Gemini 7d", 62), limit("Claude 7d", 75), limit("Gemini 5h", 14), limit("Claude 5h", 93)],
    }] }));
    const current = gemini().querySelector('[data-gemini-profile="gemini-a"]')!;
    expect(current.textContent).toContain("14%");
    expect(current.textContent).toContain("62%");
    expect(current.textContent).not.toContain("75%");
    expect(gemini().textContent?.split("14%")).toHaveLength(2);
    await act(async () => current.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    expect(current.textContent).toContain("Claude 7d");
    expect(current.textContent).toContain("93%");
    expect(gemini().querySelector('[role="switch"], input[type="checkbox"]')).toBeNull();
    expect(gemini().textContent).not.toContain("タブ用に登録");
    for (const text of ["名前", "削除", "ログイン"]) expect(button(gemini(), text)).toBeDefined();
  });
  it("lists saved accounts, marks the signed-in one and switches after confirmation", async () => {
    await render();
    const section = gemini();
    expect(section.textContent?.split("user-a@example.test")).toHaveLength(2);
    const rowA = section.querySelector('[data-gemini-profile="gemini-a"]')!;
    const rowB = section.querySelector('[data-gemini-profile="gemini-b"]')!;
    expect(rowA.textContent).toContain("使用中");
    expect(button(rowA, "切り替える")).toBeUndefined();

    await act(async () => button(rowB, "切り替える")!.click());
    expect(vi.mocked(confirm)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(invoke)).toHaveBeenCalledWith("switch_gemini_account", { profileId: "gemini-b" });
    expect(gemini().querySelector('[data-gemini-profile="gemini-b"]')!.textContent).toContain("使用中");
  });

  it("does not offer removing the signed-in account", async () => {
    await render();
    const rowA = gemini().querySelector('[data-gemini-profile="gemini-a"]')!;
    expect(button(rowA, "削除")!.disabled).toBe(true);
    expect(button(gemini().querySelector('[data-gemini-profile="gemini-b"]')!, "削除")!.disabled).toBe(false);
  });

  it("lists again after a switch even when a list was already running", async () => {
    await render();
    const { useGeminiAccountStore } = await import("../../src/stores/geminiAccountStore");
    const before = vi.mocked(invoke).mock.calls.filter(([command]) => command === "list_gemini_accounts").length;
    await act(async () => {
      const running = useGeminiAccountStore.getState().fetch();
      await useGeminiAccountStore.getState().switchTo("gemini-b");
      await running;
    });
    const lists = vi.mocked(invoke).mock.calls.filter(([command]) => command === "list_gemini_accounts").length;
    expect(lists - before).toBe(2);
    expect(useGeminiAccountStore.getState().live?.matched_profile_id).toBe("gemini-b");
  });

  it("does not switch when the confirmation is declined", async () => {
    vi.mocked(confirm).mockResolvedValueOnce(false);
    await render();
    await act(async () => button(gemini().querySelector('[data-gemini-profile="gemini-b"]')!, "切り替える")!.click());
    expect(vi.mocked(invoke).mock.calls.some(([command]) => command === "switch_gemini_account")).toBe(false);
  });

  it("shows why a switch failed", async () => {
    ipc.switchFails = true;
    await render();
    await act(async () => button(gemini().querySelector('[data-gemini-profile="gemini-b"]')!, "切り替える")!.click());
    expect(gemini().textContent).toContain("agy でログインし直してください");
  });

  it("explains how to add an account instead of saying only one is allowed", async () => {
    await render();
    await act(async () => button(gemini(), "＋")!.click());
    expect(gemini().textContent).toContain("足したいアカウントにログインし直してください");
    expect(gemini().textContent).not.toContain("1 つのアカウントだけ");
  });

  it("renames a saved account", async () => {
    await render();
    const row = () => gemini().querySelector('[data-gemini-profile="gemini-b"]')!;
    await act(async () => row().querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    await act(async () => button(row(), "名前")!.click());
    const input = row().querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "仕事用");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button(row(), "保存")!.click());
    expect(vi.mocked(invoke)).toHaveBeenCalledWith("rename_gemini_account", { profileId: "gemini-b", label: "仕事用" });
    expect(row().textContent).toContain("仕事用 (user-b@example.test)");
    expect(row().querySelector("input")).toBeNull();
  });

  it("brings the Gemini section into focus when settings are opened for it", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => root.render(<UsageTab accountSection={{ provider: "gemini" }} />));
    expect(document.activeElement).toBe(gemini());
  });

  it("says why the accounts are not listed where switching is unsupported", async () => {
    await render();
    expect(gemini().textContent).not.toContain("Windows だけで使えます");
    await act(async () => root.unmount());
    host.remove();
    __resetGeminiAccountStoreForTests();
    ipc.gemini = { ...accounts(), profiles: [], supported: false };
    await render();
    expect(gemini().textContent).toContain("アカウントの切り替えは Windows だけで使えます");
    await act(async () => root.unmount());
    host.remove();
    __resetGeminiAccountStoreForTests();
    ipc.gemini = { ...accounts(), profiles: [], supported: false,
      live: { ...accounts().live, error: "cli_account.error.gemini_trial" } };
    await render();
    expect(gemini().textContent).toContain("試用版ではアカウントを切り替えられません");
    expect(gemini().textContent).not.toContain("Windows だけで使えます");
  });

  it("hides the account list where switching is unsupported", async () => {
    ipc.gemini = { ...accounts(), profiles: [], supported: false };
    await render();
    expect(gemini().querySelector("[data-gemini-profile]")).toBeNull();
    expect(button(gemini(), "ログイン")).toBeDefined();
  });
});

describe("agy tabs named before a switch", () => {
  const tab = (sessionId: string, target?: string) => ({ sessionId, launchEnv: target ? { MYCMUX_LAUNCH_TARGET: target } : undefined });
  const seen = (liveAgentKind: string | null) => ({ liveAgentKind, liveAgentObservationKnown: true });
  const workspaces = (...tabs: ReturnType<typeof tab>[]) => [{ panes: [{ tabs }] }];

  it("counts an agy typed into a shell tab", () => {
    expect(countAgyTabs(workspaces(tab("shell")), { shell: seen("antigravity") })).toBe(1);
  });

  it("does not count a tab whose agy has ended, and keeps the launch target while unknown", () => {
    expect(countAgyTabs(workspaces(tab("ended", "agy")), { ended: seen(null) })).toBe(0);
    expect(countAgyTabs(workspaces(tab("pending", "agy")),
      { pending: { liveAgentKind: null, liveAgentObservationKnown: false } })).toBe(1);
  });

  it("passes what is running to the warning shown before a switch", async () => {
    useWorkspaceListStore.setState({ workspaces: workspaces(tab("shell"), tab("other"), tab("ended", "agy")) as never });
    usePaneMetadataStore.setState({ volatileMetadata: { shell: seen("antigravity"), other: seen("antigravity"), ended: seen(null) } });
    vi.mocked(confirm).mockResolvedValueOnce(false);
    await render();
    await act(async () => button(gemini(), "切り替える")!.click());
    expect(vi.mocked(confirm).mock.calls[0][0]).toContain("Gemini (agy) のタブが 2 件開いています");
    usePaneMetadataStore.setState({ volatileMetadata: {} });
  });
});

describe("Gemini switching rules", () => {
  it("never joins automatic switching or per-tab accounts", () => {
    expect(SWITCHABLE_PROVIDERS).not.toContain("gemini");
  });

  it("counts unobserved agy tabs by launch target and names them in the warning", () => {
    const tab = (target?: string) => ({ sessionId: "unobserved", launchEnv: target ? { MYCMUX_LAUNCH_TARGET: target } : undefined });
    expect(countAgyTabs([{ panes: [{ tabs: [tab("agy"), tab("claude"), tab()] }, { tabs: [tab("agy")] }] }], {})).toBe(2);
    expect(countAgyTabs([{ panes: [{ tabs: [tab("agy-resume"), tab("grok-resume")] }] }], {})).toBe(1);
    expect(geminiSwitchWarningText(2, "北斗学院")).toContain("Gemini (agy) のタブが 2 件開いています");
    expect(geminiSwitchWarningText(0, "北斗学院")).toContain("「北斗学院」へ切り替えます");
  });
});
