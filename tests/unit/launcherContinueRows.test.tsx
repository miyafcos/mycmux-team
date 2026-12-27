// @vitest-environment jsdom
//
// Both last-conversation shortcuts survive the addition of individual Grok rows.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const settings = {
    launcherHiddenIds: [] as string[],
    agentServiceVisibility: {} as Record<string, boolean>,
    crsmShowClaude: true,
    crsmShowCodex: true,
    crsmShowClaudeCodex: true,
    hideSessionsWithoutUserMessages: true,
  };
  const dirs = { view: null, load: async () => {} };
  const layout = {
    addTabToPaneWithOptions: vi.fn(),
    addWebTabToPane: () => {},
    removeTabFromPane: () => {},
  };
  const ui = { setActivePaneId: () => {}, requestSettingsTab: () => {} };
  return { settings, dirs, layout, ui };
});

vi.mock("../../src/lib/ipc", () => ({
  crsmListSessions: vi.fn(async () => []),
  launcherRecordDirMru: vi.fn(async () => {}),
}));
vi.mock("../../src/stores/settingsStore", () => ({
  useSettingsStore: Object.assign(
    (select: (state: typeof mocks.settings) => unknown) => select(mocks.settings),
    { getState: () => mocks.settings, subscribe: () => () => {} },
  ),
}));
vi.mock("../../src/stores/syncedPersist", async (original) => ({
  ...await original<typeof import("../../src/stores/syncedPersist")>(),
  readSyncedPersistedState: () => null,
}));
vi.mock("../../src/stores/launcherDirsStore", () => ({
  useLauncherDirsStore: (select: (state: typeof mocks.dirs) => unknown) => select(mocks.dirs),
}));
vi.mock("../../src/stores/workspaceLayoutStore", () => ({
  useWorkspaceLayoutStore: (select: (state: typeof mocks.layout) => unknown) => select(mocks.layout),
}));
vi.mock("../../src/stores/uiStore", () => ({
  useUiStore: Object.assign(
    (select: (state: typeof mocks.ui) => unknown) => select(mocks.ui),
    { getState: () => mocks.ui, subscribe: () => () => {} },
  ),
}));

import LauncherPane from "../../src/components/workspace/LauncherPane";
import { launcherStrings as S } from "../../src/components/workspace/launcherStrings";
import { useCliAccountStore } from "../../src/stores/cliAccountStore";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = () => {};

let host: HTMLDivElement;
let root: Root;

async function mountLauncher(): Promise<void> {
  await act(async () => {
    root.render(<LauncherPane workspaceId="ws" paneId="pane" tabId="tab" sessionId="session" isActive={false} />);
  });
  await act(async () => { await Promise.resolve(); });
}

const continueButtons = () => [...host.querySelectorAll("button")].filter((button) => button.textContent?.includes(S.continuePreview));

beforeEach(() => {
  mocks.settings.agentServiceVisibility = {};
  mocks.settings.launcherHiddenIds = [];
  mocks.layout.addTabToPaneWithOptions.mockClear();
  useCliAccountStore.setState({ profiles: [{ id: "codex-fixture", provider: "codex" } as never] });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("launcher 続きから rows for CLIs the list cannot read", () => {
  it("asks each CLI for its own last conversation", async () => {
    await mountLauncher();
    expect(continueButtons().map((button) => button.textContent)).toEqual([
      "Grok" + S.continuePreview,
      "agy" + S.continuePreview,
    ]);
    expect(host.textContent).toContain(S.listScopeContinueRows(["agy"]));
    expect(host.textContent).toContain(S.listScopeAccount);

    await act(async () => continueButtons()[0].click());
    expect(mocks.layout.addTabToPaneWithOptions).toHaveBeenLastCalledWith("ws", "pane", expect.objectContaining({
      agentKind: "grok",
      launchEnv: { MYCMUX_LAUNCH_TARGET: "grok-resume" },
    }));
  });

  it("starts agy with the continue target and no session kind", async () => {
    await mountLauncher();
    await act(async () => continueButtons()[1].click());
    expect(mocks.layout.addTabToPaneWithOptions).toHaveBeenLastCalledWith("ws", "pane", expect.objectContaining({
      agentId: "shell-starter",
      agentKind: undefined,
      launchEnv: { MYCMUX_LAUNCH_TARGET: "agy-resume" },
    }));
  });

  it("leaves out the account-tab line when no Codex account is registered", async () => {
    useCliAccountStore.setState({ profiles: [] });
    await mountLauncher();
    expect(host.textContent).toContain(S.listScopeContinueRows(["agy"]));
    expect(host.textContent).not.toContain(S.listScopeAccount);
  });

  it.each([false, true])("shows one account notice for Grok with or without Codex (both = %s)", async (both) => {
    useCliAccountStore.setState({
      profiles: (both ? ["grok", "codex"] : ["grok"]).map((provider) => ({ id: provider, provider } as never)),
    });
    await mountLauncher();
    expect(host.textContent?.split("アカウントを指定したタブの会話は出ません")).toHaveLength(2);
    expect(host.textContent).not.toContain("Grok の会話は一覧に出ません");
  });

  it("follows the service visibility switches", async () => {
    mocks.settings.agentServiceVisibility = { grok: false, codex: false };
    await mountLauncher();
    expect(continueButtons()).toHaveLength(1);
    expect(host.textContent).toContain(S.listScopeContinueRows(["agy"]));
    expect(host.textContent).not.toContain(S.listScopeAccount);
  });
});
