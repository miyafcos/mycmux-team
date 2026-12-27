// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  codexChoices: vi.fn(), list: vi.fn(), tokens: vi.fn(), homes: vi.fn(), accountSubscription: vi.fn(async () => {}),
  accountState: { profiles: [] as Array<{ id: string; label: string }>, loading: false, fetch: vi.fn(async () => {}) },
  settings: { savedClaudeLaunches: [] as Array<import("../../src/lib/claudeLaunchProfile").SavedClaudeLaunch>,
    addSavedClaudeLaunch: vi.fn(), removeSavedClaudeLaunch: vi.fn(), launcherHiddenIds: [], crsmShowClaude: true, crsmShowCodex: true, crsmShowClaudeCodex: true, hideSessionsWithoutUserMessages: true },
  dirs: { view: null, load: async () => {} },
  layout: { addTabToPaneWithOptions: vi.fn(), addWebTabToPane: vi.fn(), removeTabFromPane: vi.fn() },
  ui: { setActivePaneId: vi.fn(), requestSettingsTab: vi.fn() },
}));
vi.mock("../../src/lib/ipc", () => ({
  crsmListSessions: async () => [], launcherRecordDirMru: async () => {},
  listCliAccounts: mocks.list, getCliLaunchTokens: mocks.tokens, listCliAccountHomes: mocks.homes,
}));
vi.mock("../../src/stores/settingsStore", () => ({ useSettingsStore: (select: (s: typeof mocks.settings) => unknown) => select(mocks.settings) }));
vi.mock("../../src/stores/launcherDirsStore", () => ({ useLauncherDirsStore: (select: (s: typeof mocks.dirs) => unknown) => select(mocks.dirs) }));
vi.mock("../../src/stores/workspaceLayoutStore", () => ({ useWorkspaceLayoutStore: (select: (s: typeof mocks.layout) => unknown) => select(mocks.layout) }));
vi.mock("../../src/stores/uiStore", () => ({ useUiStore: Object.assign((select: (s: typeof mocks.ui) => unknown) => select(mocks.ui), { getState: () => mocks.ui, subscribe: () => () => {} }) }));
vi.mock("../../src/stores/cliAccountStore", () => ({ useCliAccountStore: Object.assign((select: (s: typeof mocks.accountState) => unknown) => select(mocks.accountState), { getState: () => mocks.accountState }) }));

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tauri-apps/api/core")>(),
  invoke: (command: string) => command === "codex_model_choices" ? mocks.codexChoices() : Promise.resolve([]),
}));

const accountChangeListeners = new Set<() => void>();
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, listener: () => void) => {
    if (name === "tab-account-evidence-updated") {
      await mocks.accountSubscription();
      accountChangeListeners.add(listener);
    }
    return () => { accountChangeListeners.delete(listener); };
  }),
}));

import { useAgentServiceDetectionStore } from "../../src/stores/agentServiceDetectionStore";
import LauncherPane from "../../src/components/workspace/LauncherPane";
import AgentSelector from "../../src/components/setup/AgentSelector";
import { normalizeSavedClaudeLaunches } from "../../src/lib/claudeLaunchProfile";
import { ClaudeLaunchBadge } from "../../src/components/layout/ClaudeLaunchBadge";
import { TabAccountBadge } from "../../src/components/layout/TabAccountBadge";
import { buildLaunchSpecEnv, getCatalogEntry, LAUNCHABLE_AGENTS, type PaneLaunchSpec } from "../../src/lib/agentCatalog";
import { launcherStrings as S } from "../../src/components/workspace/launcherStrings";
import { moveSpecRow, specRowsFor } from "../../src/components/workspace/launcherModel";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const scrollIntoView = vi.fn();
Element.prototype.scrollIntoView = scrollIntoView;
let host: HTMLDivElement;
let root: Root;
const profiles = ["claude", "codex", "grok"].flatMap(provider =>
  ["ready", "missing", "expired", "created", "awaiting_login", "needs_login"].map(state => ({
    id: provider + "-" + state, provider, label: provider + " " + state,
  })));
const snapshot = { profiles, live: [], active: { claude: null, codex: null, grok: null }, orphans: [], backup_root: "", generated_at: "" };
const tokens = [
  { profile_id: "claude-ready", expires_at: "2099-01-01T00:00:00Z" },
  { profile_id: "claude-expired", expires_at: "2000-01-01T00:00:00Z" },
];
const homes = ["codex", "grok"].flatMap(provider => ["ready", "created", "awaiting_login", "needs_login"].map(state => ({
  provider, profile_id: provider + "-" + state, state, owner: state === "needs_login" ? "mismatch" : "matched", generation: 1,
})));
beforeEach(() => {
  vi.clearAllMocks();
  mocks.settings.savedClaudeLaunches = [];
  mocks.settings.addSavedClaudeLaunch.mockImplementation((entry) => {
    mocks.settings.savedClaudeLaunches = [...mocks.settings.savedClaudeLaunches, entry];
    return true;
  });
  mocks.codexChoices.mockReset().mockResolvedValue([]);
  useAgentServiceDetectionStore.setState({
    detection: { status: "success", installed: Object.fromEntries(LAUNCHABLE_AGENTS.map(entry => [entry.target, true])) },
    refresh: vi.fn(async () => {}),
  });
  mocks.list.mockResolvedValue(snapshot);
  mocks.tokens.mockReset().mockResolvedValue(tokens);
  mocks.accountSubscription.mockReset().mockResolvedValue(undefined);
  mocks.homes.mockResolvedValue(homes);
  mocks.accountState.profiles = profiles;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

function button(label: string, scope: ParentNode = host): HTMLButtonElement {
  const found = [...scope.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === label || b.getAttribute("aria-label") === label);
  expect(found, label).toBeDefined();
  return found!;
}
async function click(label: string, scope: ParentNode = host) { await act(async () => button(label, scope).click()); }
async function key(value: string) { await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true })); }); }
async function open(target: string) {
  await act(async () => root.render(<LauncherPane workspaceId="ws" paneId="pane" tabId="tab" sessionId="session" isActive />));
  await click(S.specTooltip(getCatalogEntry(target)!.label));
}
const accountRow = () => host.querySelector<HTMLElement>("[data-launch-account-row]")!;
const env = () => mocks.layout.addTabToPaneWithOptions.mock.calls.at(-1)?.[2]?.launchEnv;


describe("launcher chip cursor", () => {
  async function mouseClick(chip: HTMLButtonElement) {
    await act(async () => {
      chip.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      chip.click();
    });
  }

  const group = (id: string) => host.querySelector<HTMLElement>(`[data-profile-row="${id}"]`)!;

  it.each([
    ["subagent", "Sonnet", "Haiku"],
    ["collab", "codex", "agy"],
    ["collab:grok:model", "Grok 4.7", "Grok 4.7 Fast"],
  ])("clears the %s outline on mouse deselection and restores it for the keyboard", async (id, label, nextLabel) => {
    await open("claude");
    if (id === "collab:grok:model") await click("grok", group("collab"));
    const chip = button(label, group(id));
    const next = button(nextLabel, group(id));

    await mouseClick(chip);
    expect(chip.getAttribute("aria-pressed")).toBe("true");
    await mouseClick(chip);
    expect(chip.getAttribute("aria-pressed")).toBe("false");
    expect(["", "none"]).toContain(chip.style.outline);

    await key("ArrowRight");
    expect(next.getAttribute("aria-pressed")).toBe("false");
    expect(next.style.outline).toContain("solid");
    await key(" ");
    expect(next.getAttribute("aria-pressed")).toBe("true");
    expect(next.style.outline).toContain("solid");

    await mouseClick(chip);
    expect(chip.getAttribute("aria-pressed")).toBe("true");
    expect(["", "none"]).toContain(chip.style.outline);
    expect(["", "none"]).toContain(next.style.outline);

    await key(" ");
    expect(chip.getAttribute("aria-pressed")).toBe("false");
    expect(chip.style.outline).toContain("solid");
  });

  it("shows the collaboration effort cursor on Tab and clears it on a click", async () => {
    await open("claude");
    await click("grok", group("collab"));
    await mouseClick(button("Grok 4.7", group("collab:grok:model")));
    await key("Tab");
    const effort = group("collab:grok:effort");
    expect(button(S.specDefault, effort).style.outline).toContain("solid");
    const low = button("low", effort);
    await mouseClick(low);
    expect(low.getAttribute("aria-pressed")).toBe("true");
    expect(["", "none"]).toContain(low.style.outline);
  });

  it("marks an unavailable account on the keyboard while keeping the account picked by mouse", async () => {
    await open("codex");
    const selected = button("codex ready", accountRow());
    await mouseClick(selected);
    expect(["", "none"]).toContain(selected.style.outline);

    await mouseClick(button(S.modelManual));
    const input = host.querySelector<HTMLInputElement>(`input[aria-label="${S.modelLabel}"]`)!;
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }));
    });
    expect(selected.style.outline).toContain("solid");
    await key("ArrowRight");
    const unavailable = button("codex needs_login", accountRow());
    expect(unavailable.style.outline).toContain("solid");
    expect(unavailable.getAttribute("aria-pressed")).toBe("false");
    expect(selected.getAttribute("aria-pressed")).toBe("true");
  });
});

describe("Claude Code launch profiles", () => {
  const flag = "MYCMUX_LAUNCH_COLLAB";
  const row = () => host.querySelector<HTMLElement>('[data-profile-row="collab"]')!;
  it("supports both tools and resets the picker on reopen", async () => {
    await open("claude");
    expect(button(S.collabNone, row()).getAttribute("aria-pressed")).toBe("true");
    await click("codex", row());
    await click("agy", row());
    await click(S.launchButton);
    expect(env()?.[flag]).toBe("codex,agy");
    await click(S.cancel);
    await click(S.specTooltip(getCatalogEntry("claude")!.label));
    await click(S.launchButton);
    expect(env()).not.toHaveProperty(flag);
  });

  it("moves to collaboration and toggles the current tool with Space", async () => {
    await open("claude");
    for (let i = 0; i < 4; i++) await key("ArrowDown");
    await key("ArrowRight");
    await key(" ");
    expect(button("codex", row()).getAttribute("aria-pressed")).toBe("true");
    await key("Enter");
    expect(env()?.[flag]).toBe("codex");
  });

  it("toggles model candidates independently and restricts the shared effort", async () => {
    useAgentServiceDetectionStore.setState({ detection: { status: "success", installed: { grok: false }, collab: { grok: true } } });
    await open("claude");
    await click("grok", row());
    const sub = host.querySelector<HTMLElement>('[data-profile-row="subagent"]')!;
    const grok = host.querySelector<HTMLElement>('[data-profile-row="collab:grok:model"]')!;
    const effort = host.querySelector<HTMLElement>('[data-profile-row="collab:grok:effort"]')!;
    await click("Haiku", sub);
    await click("Sonnet", sub);
    await click("Grok 4.7", grok);
    await click("xhigh", effort);
    await click("Grok 4.5", grok);
    expect(effort.textContent).not.toContain("xhigh");
    await click(S.launchButton);
    expect(env()).toMatchObject({ MYCMUX_LAUNCH_SUBAGENT_MODELS: "sonnet,haiku", MYCMUX_LAUNCH_COLLAB_GROK_MODELS: "grok-4.7,grok-4.5" });
    expect(env()).not.toHaveProperty("MYCMUX_LAUNCH_COLLAB_GROK_EFFORT");
    await click(S.specDefault, grok);
    expect(button("Grok 4.7", grok).getAttribute("aria-pressed")).toBe("false");
    expect(button("Haiku", sub).getAttribute("aria-pressed")).toBe("true");
  });

  it("hides the picker for Codex", async () => {
    await open("codex");
    expect(row()).toBeNull();
  });


  it("saves and starts a named combination, keeping composition keys in the name input", async () => {
    await open("claude");
    await click("codex", row());
    await click(S.saveCombination);
    const input = host.querySelector<HTMLInputElement>('input[aria-label="' + S.combinationName + '"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, "作業用");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const composing = new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true });
    await act(async () => { input.dispatchEvent(composing); });
    expect(composing.defaultPrevented).toBe(false);
    expect(mocks.settings.addSavedClaudeLaunch).not.toHaveBeenCalled();
    await click(S.save);
    expect(mocks.settings.addSavedClaudeLaunch).toHaveBeenCalledWith(expect.objectContaining({ name: "作業用" }));
    await click(S.cancel);
    const saved = button("作業用");
    expect(saved.hasAttribute("data-nav")).toBe(true);
    await click("作業用");
    expect(env()?.[flag]).toBe("codex");
  });

  describe("pending combination save", () => {
    const nameInput = () => host.querySelector<HTMLInputElement>('input[aria-label="' + S.combinationName + '"]');

    async function typeName(value: string) {
      const input = nameInput()!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }

    async function reopenName() {
      await act(async () => {
        nameInput()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      });
      expect(nameInput()).toBeNull();
      await click(S.saveCombination);
    }

    async function startSave() {
      let finish!: (saved: boolean) => void;
      let fail!: (error: Error) => void;
      mocks.settings.addSavedClaudeLaunch.mockReturnValueOnce(new Promise<boolean>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      }));
      await open("claude");
      await click(S.saveCombination);
      await typeName("first");
      await click(S.save);
      expect(mocks.settings.addSavedClaudeLaunch).toHaveBeenCalledWith({ name: "first", model: "", effort: "", profile: {} });
      return { finish, fail };
    }

    it.each(["edit", "edit back", "reopen"] as const)("keeps the next name and focus after a successful save (%s)", async change => {
      const { finish } = await startSave();
      if (change === "reopen") await reopenName();
      await typeName("next");
      if (change === "edit back") await typeName("first");
      const expected = change === "edit back" ? "first" : "next";
      const input = nameInput()!;

      await click(S.save);
      expect(mocks.settings.addSavedClaudeLaunch).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(input);
      await act(async () => finish(true));
      expect(nameInput()).toBe(input);
      expect(input.value).toBe(expected);
      expect(document.activeElement).toBe(input);

      if (change === "edit back") await typeName("next");
      await click(S.save);
      expect(mocks.settings.addSavedClaudeLaunch).toHaveBeenCalledTimes(2);
      expect(mocks.settings.addSavedClaudeLaunch).toHaveBeenLastCalledWith(expect.objectContaining({ name: "next" }));
      expect(nameInput()).toBeNull();
    });

    describe.each(["unchanged", "edited", "reopened"] as const)("with the name %s", change => {
      it.each([
        ["duplicate", S.combinationNameDuplicate],
        ["write failure", S.combinationSaveFailed],
      ] as const)("shows a %s error only for the submitted name", async (failure, message) => {
        const { finish, fail } = await startSave();
        if (change === "edited") await typeName("next");
        if (change === "reopened") await reopenName();
        const input = nameInput()!;
        await act(async () => {
          if (failure === "duplicate") finish(false);
          else fail(new Error("write failed"));
        });
        expect(nameInput()).toBe(input);
        expect(document.activeElement).toBe(input);
        expect(host.querySelector("form [role=alert]")?.textContent).toBe(change === "unchanged" ? message : undefined);
      });
    });
  });

  it("reopens a stale combination and disables a missing tool", async () => {
    useAgentServiceDetectionStore.setState({ detection: { status: "success", installed: { codex: true, agy: false } } });
    mocks.settings.savedClaudeLaunches.push({
      name: "旧設定", model: "retired", effort: "", profile: { collab: { agy: {} } },
    });
    await act(async () => root.render(<LauncherPane workspaceId="ws" paneId="pane" tabId="tab" sessionId="session" isActive />));
    await click("旧設定");
    expect(button("agy", row()).disabled).toBe(true);
    expect(button(S.launchButton).disabled).toBe(true);
    expect(mocks.layout.addTabToPaneWithOptions).not.toHaveBeenCalled();
  });

  it.each([
    [{ profile: { collab: { codex: false } } }, "profile.collab.codex"],
    [{ profile: [] }, "profile"],
    [{ model: ["sonnet"] }, "model"],
  ] as const)("keeps an invalid saved field in the editor through rehydration: %j", async (value, path) => {
    mocks.settings.savedClaudeLaunches = normalizeSavedClaudeLaunches(normalizeSavedClaudeLaunches([{ name: "broken", ...value }]));
    await act(async () => root.render(<LauncherPane workspaceId="ws" paneId="pane" tabId="tab" sessionId="session" isActive />));
    await click("broken");
    expect(host.querySelector("[role=status]")?.textContent).toContain(path);
    expect(button(S.launchButton).disabled).toBe(true);
    expect(mocks.layout.addTabToPaneWithOptions).not.toHaveBeenCalled();
    await click(S.resetInvalidFields);
    expect(button(S.launchButton).disabled).toBe(false);
  });

  it.each(["idle", "detecting", "waiting-for-path", "failed"] as const)("waits for confirmed tools in %s", async (status) => {
    useAgentServiceDetectionStore.setState({ detection: { status } });
    mocks.settings.savedClaudeLaunches.push({ name: "agy saved", model: "", effort: "", profile: { collab: { agy: {} } } });
    await act(async () => root.render(<LauncherPane workspaceId="ws" paneId="pane" tabId="tab" sessionId="session" isActive />));
    await click("agy saved");
    expect(mocks.layout.addTabToPaneWithOptions).not.toHaveBeenCalled();
    expect(button("agy", row()).disabled).toBe(true);
    expect(button(S.launchButton).disabled).toBe(true);
    if (status === "failed" || status === "waiting-for-path") await click(S.detectToolsAgain);
    await act(async () => useAgentServiceDetectionStore.setState({ detection: { status: "success", installed: { agy: true } } }));
    expect(button("agy", row()).disabled).toBe(false);
    expect(button(S.launchButton).disabled).toBe(false);
  });

  it("uses installed Codex efforts for saved combinations and the picker", async () => {
    mocks.codexChoices.mockResolvedValue([{ value: "gpt-6.2-sol", label: "Sol", efforts: [] }]);
    mocks.settings.savedClaudeLaunches.push({ name: "old effort", model: "", effort: "", profile: { collab: { codex: { models: ["gpt-6.2-sol"], effort: "max" } } } });
    await act(async () => root.render(<LauncherPane workspaceId="ws" paneId="pane" tabId="tab" sessionId="session" isActive />));
    await click("old effort");
    expect(mocks.layout.addTabToPaneWithOptions).not.toHaveBeenCalled();
    expect(button(S.launchButton).disabled).toBe(true);
    expect(host.querySelector('[data-profile-row="collab:codex:effort"]')).toBeNull();
    await click("Sol (6.2)", host.querySelector('[data-profile-row="collab:codex:model"]')!);
    await click("Sol (6.2)", host.querySelector('[data-profile-row="collab:codex:model"]')!);
    expect(host.querySelector('[data-profile-row="collab:codex:effort"]')).toBeNull();
    expect(button(S.launchButton).disabled).toBe(false);
  });

  it("edits a saved Codex model missing from a nonempty local catalog and offers only installed chips", async () => {
    mocks.codexChoices.mockResolvedValue([{ value: "gpt-6.2-sol", label: "Sol", efforts: [] }]);
    mocks.settings.savedClaudeLaunches.push({ name: "absent", model: "", effort: "",
      profile: { collab: { codex: { models: ["gpt-6.2-astra"] } } } });
    await act(async () => root.render(<LauncherPane workspaceId="ws" paneId="pane" tabId="tab" sessionId="session" isActive />));
    await click("absent");
    expect(mocks.layout.addTabToPaneWithOptions).not.toHaveBeenCalled();
    expect(button(S.launchButton).disabled).toBe(true);
    const models = host.querySelector('[data-profile-row="collab:codex:model"]')!;
    expect([...models.querySelectorAll("button")].map(b => b.title)).toEqual(["", "gpt-6.2-sol"]);
    await click(S.specDefault, models);
    expect(button(S.launchButton).disabled).toBe(false);
  });

  it.each(["double click", "closed", "inactive", "replaced"] as const)("guards a pending saved launch on %s", async change => {
    let finish!: (models: unknown[]) => void;
    mocks.codexChoices.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    mocks.settings.savedClaudeLaunches.push({ name: "pending", model: "", effort: "",
      profile: { collab: { codex: { models: ["gpt-6.2-astra"] } } } });
    const render = (id: string, active: boolean) => root.render(
      <LauncherPane workspaceId="ws" paneId="pane" tabId={id} sessionId="session" isActive={active} />);
    await act(async () => render("tab", true));
    await click("pending");
    if (change === "double click") await click("pending");
    if (change === "closed") await act(async () => root.render(null));
    if (change === "inactive") await act(async () => render("tab", false));
    if (change === "replaced") await act(async () => render("next", true));
    expect(mocks.codexChoices).toHaveBeenCalledTimes(1);
    await act(async () => finish([]));
    expect(mocks.layout.addTabToPaneWithOptions).toHaveBeenCalledTimes(change === "double click" ? 1 : 0);
    if (change === "double click") expect(env()?.MYCMUX_LAUNCH_COLLAB_CODEX_MODELS).toBe("gpt-6.2-astra");
  });

  it("saves a named combination with only the keyboard", async () => {
    await open("claude");
    for (let n = 0; n < 6; n++) await key("Tab");
    expect(document.activeElement).toBe(button(S.saveCombination));
    await key("Enter");
    const input = host.querySelector<HTMLInputElement>('input[aria-label="' + S.combinationName + '"]')!;
    expect(document.activeElement).toBe(input);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "keyboard");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(mocks.settings.addSavedClaudeLaunch).toHaveBeenCalledWith(expect.objectContaining({ name: "keyboard" }));
    await key("Escape");
    expect(button("keyboard")).toBeDefined();
    expect(mocks.layout.addTabToPaneWithOptions).not.toHaveBeenCalled();
  });

  it("leaves native Enter and Space on the focused save button available", async () => {
    await open("claude");
    const save = button(S.saveCombination);
    await act(async () => save.focus());
    for (const key of ["Enter", " "]) {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      await act(async () => { save.dispatchEvent(event); });
      expect(event.defaultPrevented).toBe(false);
    }
    expect(mocks.layout.addTabToPaneWithOptions).not.toHaveBeenCalled();
  });

  it("shows the badge from a recorded profile", async () => {
    await act(async () => root.render(<ClaudeLaunchBadge profile={{ subagent_models: ["sonnet", "haiku"], collab: { codex: {}, agy: {} } }} />));
    const badge = host.querySelector("[data-claude-launch-badge]");
    expect(badge?.getAttribute("title")).toContain("codex");
    expect(badge?.getAttribute("title")).toContain("sonnet, haiku");
    expect(badge?.querySelectorAll("svg")).toHaveLength(2);
  });
});

describe("L12b launcher reads saved registrations", () => {
  it("shows just default and one management link when there are zero registrations", async () => {
    mocks.tokens.mockResolvedValue([]);
    await open("claude");
    expect([...accountRow().querySelectorAll("button")].map(button => button.textContent)).toEqual([
      S.specDefault, "アカウント管理でタブ用に登録",
    ]);
    expect(accountRow().querySelector("[data-claude-setup-token]")).toBeNull();
  });

  it("rereads a save before the start response without selecting the registered account", async () => {
    mocks.tokens.mockResolvedValue([]);
    await open("claude");
    mocks.tokens.mockResolvedValue(tokens);
    await act(async () => { for (const notify of accountChangeListeners) notify(); });
    expect(button("claude ready", accountRow()).disabled).toBe(false);
    expect(button("claude ready", accountRow()).getAttribute("aria-pressed")).toBe("false");
    expect(button(S.specDefault, accountRow()).getAttribute("aria-pressed")).toBe("true");
    await click("claude ready", accountRow());
    await click(S.launchButton);
    expect(env()?.MYCMUX_LAUNCH_ACCOUNT).toBe("claude-ready");
  });

  it.each([true, false])("checks the chosen Grok account before asking for its latest conversation (loaded %s)", async loaded => {
    if (!loaded) mocks.accountState.profiles = [];
    await act(async () => root.render(<LauncherPane workspaceId="ws" paneId="pane" tabId="tab" sessionId="session" isActive />));
    if (loaded) {
      await click("Grok" + S.continuePreview);
    } else {
      act(() => host.querySelector("input")!.focus());
      const index = Number(button("Grok" + S.continuePreview).dataset.nav);
      for (let i = 0; i < index; i++) await key("ArrowDown");
      await key("Tab");
    }
    expect(mocks.layout.addTabToPaneWithOptions).not.toHaveBeenCalled();
    expect(host.querySelector("[data-launcher-spec]")?.textContent).not.toContain(S.modelLabel);
    await click("grok ready", accountRow());
    mocks.homes.mockResolvedValueOnce([]);
    await click(S.launchButton);
    expect(mocks.layout.addTabToPaneWithOptions).not.toHaveBeenCalled();
    await click(S.launchButton);
    expect(env()).toEqual({ MYCMUX_LAUNCH_TARGET: "grok-resume", MYCMUX_LAUNCH_ACCOUNT: "grok-ready" });
  });

  it("stops a previously selected home removed in another window even before notification", async () => {
    await open("grok");
    await click("grok ready", accountRow());
    mocks.homes.mockResolvedValue([]);
    await click(S.launchButton);
    await key("Enter");
    expect(mocks.layout.addTabToPaneWithOptions).not.toHaveBeenCalled();
    expect(accountRow().querySelector('[role="alert"]')?.textContent).toContain("選び直して");
    await click(S.specDefault, accountRow());
    await click(S.launchButton);
    expect(env()).toEqual({ MYCMUX_LAUNCH_TARGET: "grok" });
  });

  it("rereads on window focus and preserves the manually selected ID", async () => {
    await open("claude");
    await click("claude ready", accountRow());
    mocks.tokens.mockResolvedValue([{ ...tokens[0], owner_check: "mismatch" }]);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    const selected = button("claude ready", accountRow());
    expect(selected.disabled).toBe(true);
    expect(selected.getAttribute("aria-pressed")).toBe("true");
    expect(accountRow().textContent).toContain("不一致");
  });
});

describe("per-tab account launcher", () => {
  it("scrolls to the selected chip in the active account, model or effort row", async () => {
    await open("codex");
    await key("ArrowRight");
    expect(scrollIntoView.mock.contexts.at(-1)).toBe(button("codex ready", accountRow()));
    await key("ArrowDown");
    await key("ArrowRight");
    expect(scrollIntoView.mock.contexts.at(-1)).toBe(button("Astra (6.3)"));
    await key("ArrowDown");
    await key("ArrowRight");
    expect(scrollIntoView.mock.contexts.at(-1)).toBe(button("low"));
    await key("ArrowUp");
    await key("ArrowUp");
    expect(scrollIntoView.mock.contexts.at(-1)).toBe(button("codex ready", accountRow()));
    await key("ArrowRight");
    expect(scrollIntoView.mock.contexts.at(-1)).toBe(button("codex needs_login", accountRow()));
  });

  it.each(["claude", "codex", "grok"])("L-1 loads only on opening %s and orders account, model, effort", async target => {
    await act(async () => root.render(<LauncherPane workspaceId="ws" paneId="pane" tabId="tab" sessionId="session" isActive />));
    expect(mocks.list).not.toHaveBeenCalled();
    await click(S.specTooltip(getCatalogEntry(target)!.label));
    expect(mocks.list).toHaveBeenCalledTimes(1);
    expect(mocks.tokens).toHaveBeenCalledTimes(target === "claude" ? 1 : 0);
    expect(mocks.homes).toHaveBeenCalledTimes(target === "claude" ? 0 : 1);
    const text = host.querySelector("[data-launcher-spec]")!.textContent!;
    expect(text.indexOf(S.accountLabel)).toBeLessThan(text.indexOf(S.modelLabel));
    expect(text.indexOf(S.modelLabel)).toBeLessThan(text.indexOf(S.effortLabel));
    expect(button(S.specDefault, accountRow()).getAttribute("aria-pressed")).toBe("true");
    expect(accountRow().textContent).not.toContain(target === "claude" ? "codex ready" : "claude ready");
  });
  it.each(["claude-codex", "agy", "hermes", "omp", "cursor"])("L-1 does not offer accounts for %s", async target => {
    await act(async () => root.render(<AgentSelector slotIndex={0} value={{ target }} onChange={vi.fn()} />));
    expect(accountRow()).toBeNull();
    expect(mocks.list).not.toHaveBeenCalled();
  });
  it("L-1 never puts accounts on Web choices", async () => {
    await act(async () => root.render(<AgentSelector slotIndex={0} value={{ target: "web-chatgpt" }} onChange={vi.fn()} />));
    expect(accountRow()).toBeNull();
    expect(mocks.list).not.toHaveBeenCalled();
  });
  it.each(["claude", "codex", "grok"])("L-2 enables only usable %s registrations, with reasons", async target => {
    await open(target);
    expect(button(target + " ready", accountRow()).disabled).toBe(false);
    const invalid = target === "claude" ? "expired" : "needs_login";
    expect(button(target + " " + invalid, accountRow()).disabled).toBe(true);
    expect(accountRow().textContent).toContain(target === "claude" ? "期限切れ" : "不一致");
    expect([...accountRow().querySelectorAll("button")].map(node => node.textContent)).toEqual([
      S.specDefault, target + " ready", target + " " + invalid, S.accountManagement,
    ]);
  });
  it.each(["claude", "codex", "grok"])("L-3 passes only the selected %s account ID and leaves default env intact", async target => {
    await open(target);
    await click(S.launchButton);
    expect(env()).toEqual({ MYCMUX_LAUNCH_TARGET: target });
    await click(target + " ready", accountRow());
    await click(S.launchButton);
    expect(env()?.MYCMUX_LAUNCH_ACCOUNT).toBe(target + "-ready");
    expect(env()).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    await click(S.specDefault, accountRow());
    await click(S.launchButton);
    expect(env()).toEqual({ MYCMUX_LAUNCH_TARGET: target });
  });
  it("L-3 resets selection when another provider's editor opens", async () => {
    await open("claude");
    await click("claude ready", accountRow());
    await click(S.cancel);
    await click(S.specTooltip("Codex"));
    expect(button(S.specDefault, accountRow()).getAttribute("aria-pressed")).toBe("true");
    await click(S.launchButton);
    expect(env()).toEqual({ MYCMUX_LAUNCH_TARGET: "codex" });
  });
  it.each(["claude", "codex", "grok"])("L-4 visits unavailable %s chips without selecting them, then launches the selected account with Enter", async target => {
    await open(target);
    await key("ArrowRight");
    expect(button(target + " ready", accountRow()).getAttribute("aria-pressed")).toBe("true");
    await key("ArrowRight");
    expect(button(target + (target === "claude" ? " expired" : " needs_login"), accountRow()).getAttribute("aria-current")).toBe("true");
    expect(button(target + " ready", accountRow()).getAttribute("aria-pressed")).toBe("true");
    await key("ArrowLeft");
    await key("ArrowDown");
    await key("ArrowDown");
    await key("ArrowDown");
    await key("Enter");
    expect(env()?.MYCMUX_LAUNCH_ACCOUNT).toBe(target + "-ready");
    expect(specRowsFor(getCatalogEntry(target)!, true)).toEqual(target === "claude"
      ? ["account", "model", "effort", "subagent", "collab", "launch", "save"] : ["account", "model", "effort", "launch"]);
    expect(moveSpecRow(["account", "model", "effort", "launch"], "model", -1)).toBe("account");
  });
  it.each(["list", "tokens", "homes"] as const)("L-5 handles %s read failure with default and the management link", async failed => {
    const target = failed === "tokens" ? "claude" : "codex";
    mocks[failed].mockRejectedValue(new Error("private internal details"));
    await open(target);
    expect(accountRow().textContent).toContain(S.accountReadFailed);
    expect(accountRow().querySelectorAll("button")).toHaveLength(2);
    expect(button(S.specDefault, accountRow()).disabled).toBe(false);
    expect(host.textContent).not.toContain("private internal details");
    await click(S.launchButton);
    expect(env()).toEqual({ MYCMUX_LAUNCH_TARGET: target });
  });
  it("shows default and one management link when no accounts are registered", async () => {
    mocks.list.mockResolvedValue({ ...snapshot, profiles: [] });
    await open("claude");
    expect(accountRow().textContent).toBe(S.accountLabel + S.specDefault + S.accountManagement);
    expect(accountRow().querySelectorAll("button")).toHaveLength(2);
    await key("ArrowDown");
    scrollIntoView.mockClear();
    await key("ArrowUp");
    expect(scrollIntoView.mock.contexts.at(-1)).toBe(button(S.specDefault, accountRow()));
    await click(S.launchButton);
    expect(env()).toEqual({ MYCMUX_LAUNCH_TARGET: "claude" });
  });
  it.each(["claude", "codex", "grok"])("L-6 limits the feature note to explicitly selected Claude accounts (%s)", async target => {
    await open(target);
    expect(host.textContent).not.toContain(S.accountClaudeLimitations);
    await click(target + " ready", accountRow());
    expect(host.textContent!.includes(S.accountClaudeLimitations)).toBe(target === "claude");
  });
  it("wraps chips and gives a full title to a long label", async () => {
    const label = "長いアカウント名".repeat(12);
    mocks.list.mockResolvedValue({ ...snapshot, profiles: [{ id: "codex-ready", provider: "codex", label }] });
    await open("codex");
    const choice = button(label, accountRow());
    expect(choice.title).toBe(label);
    expect(choice.style.textOverflow).toBe("ellipsis");
    expect(choice.parentElement!.parentElement!.style.flexWrap).toBe("wrap");
  });
  it("keeps the account chips the size of the model chips when a reason line sits under a chip", async () => {
    await open("claude");
    const row = accountRow()!;
    const defaultChip = button(S.specDefault, row);
    const missing = button("claude expired", row);
    expect(missing.nextElementSibling?.textContent).toBe("期限切れ");
    expect(defaultChip.parentElement!.style.alignItems).toBe("flex-start");
    expect(missing.parentElement!.style.justifyItems).toBe("start");
    for (const chip of [defaultChip, missing]) {
      expect(chip.style.font).toBe("");
      expect(chip.style.fontFamily).toBe("inherit");
      expect(chip.style.padding).toBe("3px 8px");
      expect(chip.style.fontSize).toBe("var(--cmux-font-size-xs)");
    }
  });
});

describe("setup shares the account row", () => {
  it.each(["claude", "codex", "grok"])("carries %s account in the existing launch spec and resets on provider switch", async target => {
    let current: PaneLaunchSpec = {};
    function Setup() {
      const [spec, setSpec] = useState<PaneLaunchSpec>({ target });
      current = spec;
      return <AgentSelector slotIndex={0} value={spec} onChange={setSpec} />;
    }
    await act(async () => root.render(<Setup />));
    await click(target + " ready", accountRow());
    expect(current).toEqual({ target, account: target + "-ready" });
    const select = host.querySelector("select")!;
    await act(async () => { select.value = "hermes"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(current).toEqual({ target: "hermes" });
    expect(accountRow()).toBeNull();
  });
});

describe("T-1 tab account badges", () => {
  it("loads labels for an explicit account in a standalone window with an empty account store", async () => {
    mocks.accountState.profiles = [];
    await act(async () => root.render(<TabAccountBadge accountId="codex-ready" />));
    expect(mocks.accountState.fetch).toHaveBeenCalledTimes(1);
    mocks.accountState.profiles = profiles;
    await act(async () => root.render(<TabAccountBadge accountId="codex-ready" />));
    expect(host.textContent).toBe("codex ready");
  });
  it("shows only explicit accounts, uses the registration label, and covers removed registrations", async () => {
    await act(async () => root.render(<TabAccountBadge />));
    expect(host.textContent).toBe("");
    await act(async () => root.render(<TabAccountBadge accountId="codex-ready" />));
    expect(host.textContent).toBe("codex ready");
    expect(host.querySelector("span")!.title).toBe("アカウント: codex ready (このタブだけ)");
    await act(async () => root.render(<TabAccountBadge accountId="removed-internal-id" />));
    expect(host.textContent).toBe("登録なし");
    expect(host.querySelector("span")!.title).toBe("アカウント: 登録なし (このタブだけ)");
    expect(host.innerHTML).not.toContain("removed-internal-id");
    expect(mocks.accountState.fetch).toHaveBeenCalledTimes(1);
  });
});

describe("L12b round 2 launcher account checks", () => {
  it.each(["claude", "codex", "grok"])("passes the saved %s import ID unchanged to the launch environment", async provider => {
    const id = `unregistered-${provider}-2026-11-24T11-05-06.789+00-00-aabbccdd`;
    mocks.list.mockResolvedValue({ ...snapshot, profiles: [{ id, provider, label: "Imported account" }] });
    mocks.tokens.mockResolvedValue([{ ...tokens[0], profile_id: id }]);
    mocks.homes.mockResolvedValue([{ provider, profile_id: id, state: "ready", owner: "matched", generation: 1 }]);
    await open(provider);
    await click("Imported account", accountRow());
    await click(S.launchButton);
    expect(env()).toEqual({ MYCMUX_LAUNCH_TARGET: provider, MYCMUX_LAUNCH_ACCOUNT: id });
  });

  it.each(["grok-foreign", "codex-a/path", "codex-untrimmed "])("refuses an invalid explicit ID (%s) instead of launching default", async id => {
    mocks.list.mockResolvedValue({ ...snapshot, profiles: [{ id, provider: "codex", label: "Invalid account" }] });
    mocks.homes.mockResolvedValue([{ provider: "codex", profile_id: id, state: "ready", owner: "matched", generation: 1 }]);
    await open("codex");
    await click("Invalid account", accountRow());
    await click(S.launchButton);
    expect(mocks.layout.addTabToPaneWithOptions).not.toHaveBeenCalled();
    expect(accountRow().textContent).toContain("選び直して");
  });

  it("rejects a delayed successful launch check after a saved mismatch is displayed", async () => {
    await open("claude");
    await click("claude ready", accountRow());
    let resolveCheck!: (result: typeof tokens) => void;
    mocks.tokens.mockImplementationOnce(() => new Promise(resolve => { resolveCheck = resolve; }));
    await click(S.launchButton);
    expect(resolveCheck).toBeDefined();
    mocks.tokens.mockResolvedValue([{ ...tokens[0], owner_check: "mismatch" }]);
    await act(async () => { for (const notify of accountChangeListeners) notify(); });
    expect(button("claude ready", accountRow()).disabled).toBe(true);
    await act(async () => resolveCheck(tokens));
    expect(mocks.layout.addTabToPaneWithOptions).not.toHaveBeenCalled();
    expect(accountRow().querySelector('[role="alert"]')?.textContent).toContain("不一致");
  });

  it.each(["window focus", "focus returning to the launcher"])("rejects a delayed launch check after a mismatch is read on %s", async focus => {
    const outside = document.createElement("button");
    outside.textContent = "Outside fixture";
    host.before(outside);
    try {
      await open("claude");
      await click("claude ready", accountRow());
      let resolveCheck!: (result: typeof tokens) => void;
      mocks.tokens.mockImplementationOnce(() => new Promise(resolve => { resolveCheck = resolve; }));
      await click(S.launchButton);
      expect(resolveCheck).toBeDefined();

      mocks.tokens.mockResolvedValue([{ ...tokens[0], owner_check: "mismatch" }]);
      await act(async () => {
        if (focus === "window focus") window.dispatchEvent(new Event("focus"));
        else {
          outside.focus();
          button(S.specDefault, accountRow()).focus();
        }
      });
      expect(button("claude ready", accountRow()).disabled).toBe(true);
      await act(async () => resolveCheck(tokens));
      expect(mocks.layout.addTabToPaneWithOptions).not.toHaveBeenCalled();
      expect(accountRow().querySelector('[role="alert"]')?.textContent).toContain("不一致");
    } finally {
      outside.remove();
    }
  });

  it.each(["window focus", "saved-list notification"])("drops a launch check started during the display read from %s", async trigger => {
    await open("claude");
    await click("claude ready", accountRow());
    let resolveList!: (result: typeof tokens) => void;
    let resolveCheck!: (result: typeof tokens) => void;
    mocks.tokens.mockImplementationOnce(() => new Promise(resolve => { resolveList = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { resolveCheck = resolve; }));

    await act(async () => {
      if (trigger === "window focus") window.dispatchEvent(new Event("focus"));
      else for (const notify of accountChangeListeners) notify();
    });
    expect(resolveList).toBeDefined();
    expect(button("claude ready", accountRow()).disabled).toBe(false);
    await click(S.launchButton);
    expect(resolveCheck).toBeDefined();
    const mismatch = [{ ...tokens[0], owner_check: "mismatch" }];
    mocks.tokens.mockResolvedValue(mismatch);
    await act(async () => resolveList(mismatch));
    expect(button("claude ready", accountRow()).disabled).toBe(true);
    await act(async () => resolveCheck(tokens));
    expect(mocks.layout.addTabToPaneWithOptions).not.toHaveBeenCalled();

    await click(S.launchButton);
    expect(mocks.layout.addTabToPaneWithOptions).not.toHaveBeenCalled();
    expect(accountRow().querySelector('[role="alert"]')?.textContent).toContain("不一致");
    mocks.tokens.mockResolvedValue(tokens);
    await act(async () => window.dispatchEvent(new Event("focus")));
    await click(S.launchButton);
    expect(mocks.layout.addTabToPaneWithOptions).toHaveBeenCalledTimes(1);
    expect(env()?.MYCMUX_LAUNCH_ACCOUNT).toBe("claude-ready");
  });

  it("releases a held Grok launch as soon as the user picks default", async () => {
    await open("grok");
    await click("grok ready", accountRow());
    let resolveOld!: (result: typeof homes) => void;
    mocks.homes.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
    await click(S.launchButton);
    expect(resolveOld).toBeDefined();
    await click(S.specDefault, accountRow());
    expect(button(S.specDefault, accountRow()).getAttribute("aria-pressed")).toBe("true");
    expect(button(S.launchButton).disabled).toBe(false);
    await click(S.launchButton);
    expect(mocks.layout.addTabToPaneWithOptions).toHaveBeenCalledTimes(1);
    expect(env()).toEqual({ MYCMUX_LAUNCH_TARGET: "grok" });
    await act(async () => resolveOld(homes));
    expect(mocks.layout.addTabToPaneWithOptions).toHaveBeenCalledTimes(1);
  });

  it.each(["clicks", "arrow keys"])("drops the old Grok launch after default and back by %s", async input => {
    await open("grok");
    if (input === "clicks") await click("grok ready", accountRow());
    else await key("ArrowRight");
    expect(button("grok ready", accountRow()).getAttribute("aria-pressed")).toBe("true");
    let resolveOld!: (result: typeof homes) => void;
    mocks.homes.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
    await click(S.launchButton);
    expect(resolveOld).toBeDefined();

    if (input === "clicks") {
      await click(S.specDefault, accountRow());
      await click("grok ready", accountRow());
    } else {
      await key("ArrowLeft");
      expect(button(S.specDefault, accountRow()).getAttribute("aria-pressed")).toBe("true");
      await key("ArrowRight");
    }
    expect(button("grok ready", accountRow()).getAttribute("aria-pressed")).toBe("true");
    await act(async () => resolveOld(homes));
    expect(mocks.layout.addTabToPaneWithOptions).not.toHaveBeenCalled();
    await click(S.launchButton);
    expect(mocks.layout.addTabToPaneWithOptions).toHaveBeenCalledTimes(1);
    expect(env()?.MYCMUX_LAUNCH_ACCOUNT).toBe("grok-ready");
  });

  it("requires another launch press after a saved-list refresh even when the selection remains available", async () => {
    await open("claude");
    await click("claude ready", accountRow());
    let resolveCheck!: (result: typeof tokens) => void;
    mocks.tokens.mockImplementationOnce(() => new Promise(resolve => { resolveCheck = resolve; }));
    await click(S.launchButton);
    await act(async () => { for (const notify of accountChangeListeners) notify(); });
    await act(async () => resolveCheck([]));
    expect(mocks.layout.addTabToPaneWithOptions).not.toHaveBeenCalled();
    expect(button("claude ready", accountRow()).getAttribute("aria-pressed")).toBe("true");
    await click(S.launchButton);
    expect(mocks.layout.addTabToPaneWithOptions).toHaveBeenCalledTimes(1);
    expect(env()).toEqual({ MYCMUX_LAUNCH_TARGET: "claude", MYCMUX_LAUNCH_ACCOUNT: "claude-ready" });
  });
});

it("wraps right from a ready account through the unavailable choice and management link to default", async () => {
  await open("codex");
  await key("ArrowRight");
  expect(button("codex ready", accountRow()).getAttribute("aria-pressed")).toBe("true");
  await key("ArrowRight");
  expect(button("codex needs_login", accountRow()).getAttribute("aria-current")).toBe("true");
  await key("ArrowRight");
  expect(button(S.accountManagement, accountRow()).getAttribute("aria-current")).toBe("true");
  await key("ArrowRight");
  expect(button(S.specDefault, accountRow()).getAttribute("aria-pressed")).toBe("true");
  await key("Enter");
  expect(env()).toEqual({ MYCMUX_LAUNCH_TARGET: "codex" });
});

describe("L12b FIX5 launcher subscription", () => {
  it.each(["rejected", "still pending"] as const)(
    "refuses an explicit Claude launch with a %s list subscription", async subscription => {
      let finishSubscription = () => {};
      if (subscription === "rejected") {
        mocks.accountSubscription.mockRejectedValueOnce(new Error("fixture subscription failed"));
      } else {
        mocks.accountSubscription.mockImplementationOnce(() => new Promise<void>(resolve => { finishSubscription = resolve; }));
      }
      await open("claude");
      // A window focus can supply the list while the listener handshake is pending.
      await act(async () => window.dispatchEvent(new Event("focus")));
      await click("claude ready", accountRow());
      let finishCheck = (_result: typeof tokens) => {};
      mocks.tokens.mockImplementationOnce(() => new Promise(resolve => { finishCheck = resolve; }));
      await click(S.launchButton);
      expect(accountChangeListeners.size).toBe(0);
      mocks.tokens.mockReset().mockResolvedValue([{ ...tokens[0], owner_check: "mismatch" }]);
      await act(async () => {
        for (const notify of accountChangeListeners) notify();
        finishCheck(tokens);
      });
      expect(mocks.layout.addTabToPaneWithOptions).not.toHaveBeenCalled();
      expect(accountRow().querySelector('[role="alert"]')?.textContent).toContain("アカウントの一覧を読めませんでした");

      if (subscription === "still pending") {
        mocks.tokens.mockResolvedValue(tokens);
        await act(async () => finishSubscription());
        expect(accountChangeListeners.size).toBe(1);
        await click(S.launchButton);
        expect(mocks.layout.addTabToPaneWithOptions).toHaveBeenCalledTimes(1);
        expect(env()?.MYCMUX_LAUNCH_ACCOUNT).toBe("claude-ready");
      } else {
        await click(S.specDefault, accountRow());
        await click(S.launchButton);
        expect(mocks.layout.addTabToPaneWithOptions).toHaveBeenCalledTimes(1);
        expect(env()?.MYCMUX_LAUNCH_ACCOUNT).toBeUndefined();
      }
    },
  );


  it("discards a successful check across replacing the display subscription for the same account", async () => {
    const render = (isActive: boolean) => act(async () => root.render(
      <LauncherPane workspaceId="ws" paneId="pane" tabId="tab" sessionId="session" isActive={isActive} />,
    ));
    await open("claude");
    await click("claude ready", accountRow());
    let finishOld!: (result: typeof tokens) => void;
    mocks.tokens.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }));
    await click(S.launchButton);
    expect(button(S.launchButton).disabled).toBe(true);
    await render(false);
    await render(true);
    expect(accountChangeListeners.size).toBe(1);
    expect(button("claude ready", accountRow()).getAttribute("aria-pressed")).toBe("true");
    let finishCurrent!: (result: typeof tokens) => void;
    mocks.tokens.mockImplementationOnce(() => new Promise(resolve => { finishCurrent = resolve; }));
    await click(S.launchButton);
    await act(async () => finishOld(tokens));
    expect(button(S.launchButton).disabled).toBe(true);
    expect(mocks.layout.addTabToPaneWithOptions).not.toHaveBeenCalled();
    await act(async () => finishCurrent(tokens));
    expect(mocks.layout.addTabToPaneWithOptions).toHaveBeenCalledTimes(1);
    expect(env()?.MYCMUX_LAUNCH_ACCOUNT).toBe("claude-ready");
  });

  it("waits for the reopened list subscription instead of a disposed success", async () => {
    let finishDisposed!: () => void;
    let finishCurrent!: () => void;
    mocks.accountSubscription
      .mockImplementationOnce(() => new Promise<void>(resolve => { finishDisposed = resolve; }))
      .mockImplementationOnce(() => new Promise<void>(resolve => { finishCurrent = resolve; }));
    await open("claude");
    await key("Escape");
    await click(S.specTooltip(getCatalogEntry("claude")!.label));
    await act(async () => window.dispatchEvent(new Event("focus")));
    await click("claude ready", accountRow());
    await act(async () => finishDisposed());
    expect(accountChangeListeners.size).toBe(0);
    await click(S.launchButton);
    expect(mocks.layout.addTabToPaneWithOptions).not.toHaveBeenCalled();

    await act(async () => finishCurrent());
    expect(accountChangeListeners.size).toBe(1);
    await click(S.launchButton);
    expect(mocks.layout.addTabToPaneWithOptions).toHaveBeenCalledTimes(1);
    expect(env()?.MYCMUX_LAUNCH_ACCOUNT).toBe("claude-ready");
  });
});

describe("L12b FIX6 current subscribed launch list", () => {
  it.each(["check before notice", "notice before check", "failed initial list", "notice replaces initial list"] as const)(
    "keeps a reopened Claude launch blocked until the subscribed list is displayed (%s)", async order => {
      let finishDisposed!: () => void;
      let finishSubscription!: () => void;
      mocks.accountSubscription
        .mockImplementationOnce(() => new Promise<void>(resolve => { finishDisposed = resolve; }))
        .mockImplementationOnce(() => new Promise<void>(resolve => { finishSubscription = resolve; }));
      await open("claude");
      await key("Escape");
      await click(S.specTooltip(getCatalogEntry("claude")!.label));
      await act(async () => window.dispatchEvent(new Event("focus")));
      await click("claude ready", accountRow());
      await act(async () => finishDisposed());
      expect(accountChangeListeners.size).toBe(0);

      let finishInitial!: (value: typeof tokens) => void;
      let failInitial!: (reason: Error) => void;
      mocks.tokens.mockImplementationOnce(() => new Promise((resolve, reject) => {
        finishInitial = resolve;
        failInitial = reject;
      }));
      await act(async () => finishSubscription());
      expect(accountChangeListeners.size).toBe(1);
      expect(finishInitial).toBeTypeOf("function");

      const mismatch = [{ ...tokens[0], owner_check: "mismatch" }];
      let finishOldCheck: ((value: typeof tokens) => void) | undefined;
      mocks.tokens.mockImplementationOnce(() => new Promise(resolve => { finishOldCheck = resolve; }));
      await click(S.launchButton);
      mocks.tokens.mockReset().mockResolvedValue(mismatch);
      const notify = () => act(async () => { for (const listener of accountChangeListeners) listener(); });
      if (order === "check before notice") {
        await act(async () => finishOldCheck?.(tokens));
        expect(mocks.layout.addTabToPaneWithOptions).not.toHaveBeenCalled();
        await act(async () => finishInitial(mismatch));
        await notify();
      } else if (order === "failed initial list") {
        await act(async () => failInitial(new Error("fixture: first list failed")));
        await act(async () => finishOldCheck?.(tokens));
        mocks.tokens.mockRejectedValueOnce(new Error("fixture: list still unavailable"));
        await notify();
        mocks.tokens.mockResolvedValue(tokens);
        mocks.tokens.mockClear();
        await click(S.launchButton);
        expect(mocks.tokens).not.toHaveBeenCalled();
        expect(accountRow().querySelector('[role="alert"]')?.textContent).toContain("アカウントの一覧を読めませんでした");
      } else {
        await notify();
        await act(async () => finishOldCheck?.(tokens));
        await act(async () => finishInitial(order === "notice replaces initial list" ? tokens : mismatch));
        expect(button("claude ready", accountRow()).disabled).toBe(true);
      }
      expect(finishOldCheck).toBeUndefined();
      expect(mocks.layout.addTabToPaneWithOptions).not.toHaveBeenCalled();
      mocks.tokens.mockResolvedValue(tokens);
      await notify();
      expect(button("claude ready", accountRow()).getAttribute("aria-pressed")).toBe("true");
      expect(mocks.layout.addTabToPaneWithOptions).not.toHaveBeenCalled();
      await click(S.launchButton);
      expect(mocks.layout.addTabToPaneWithOptions).toHaveBeenCalledTimes(1);
      expect(env()?.MYCMUX_LAUNCH_ACCOUNT).toBe("claude-ready");
    },
  );
});
