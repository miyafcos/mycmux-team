import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  beginCliLogin: vi.fn(),
  cancelCliLogin: vi.fn(() => Promise.resolve()),
  killSession: vi.fn(() => Promise.resolve()),
  listCliAccounts: vi.fn(),
  switchCliAccount: vi.fn(),
  usageFetch: vi.fn<(
    refreshMetadata?: boolean, apiCommand?: ApiUsageCommand, options?: { afterSwitch: boolean },
  ) => Promise<void>>(() => Promise.resolve()),
  pushToast: vi.fn(),
  confirmDialog: vi.fn(() => Promise.resolve(false)),
  show: vi.fn(() => Promise.resolve()),
  setFocus: vi.fn(() => Promise.resolve()),
  homeDir: vi.fn(() => Promise.resolve("C:\\Users\\test")),
  checkGeminiLogin: vi.fn(() => Promise.resolve()),
  listGeminiAccounts: vi.fn((): Promise<unknown> => Promise.resolve(null)),
}));

vi.mock("../../src/lib/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/lib/ipc")>();
  return {
    ...actual,
    beginCliLogin: mocks.beginCliLogin,
    cancelCliLogin: mocks.cancelCliLogin,
    killSession: mocks.killSession,
    getHumanSentRecord: async () => ({ since: 0, sent: {} }),
    noteHumanSentIds: async () => {},
    listCliAccounts: mocks.listCliAccounts,
    switchCliAccount: mocks.switchCliAccount,
  };
});
vi.mock("../../src/lib/geminiAccounts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../src/lib/geminiAccounts")>(),
  checkGeminiLogin: mocks.checkGeminiLogin,
  listGeminiAccounts: mocks.listGeminiAccounts,
}));
vi.mock("../../src/lib/appConfirmation", () => ({ cancelAppConfirmations: vi.fn(() => false), confirm: mocks.confirmDialog }));
vi.mock("@tauri-apps/api/event", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tauri-apps/api/event")>(),
  listen: async () => () => {},
}));
vi.mock("@tauri-apps/api/path", () => ({ homeDir: mocks.homeDir }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({
  show: mocks.show, setFocus: mocks.setFocus,
}) }));
afterEach(() => { vi.restoreAllMocks(); });
vi.mock("../../src/stores/usageStore", () => ({
  useUsageStore: { getState: () => ({ fetch: mocks.usageFetch }) },
}));
vi.mock("../../src/stores/toastStore", () => ({
  useToastStore: { getState: () => ({ pushToast: mocks.pushToast }) },
}));

import type {
  ApiUsageCommand,
  CliAccountProfile,
  CliAccountsSnapshot,
  CliLoginSession,
} from "../../src/lib/ipc";
import type { Pane, PaneTab, Workspace } from "../../src/types";
import {
  __resetCliAccountStoreForTests,
  useCliAccountStore,
} from "../../src/stores/cliAccountStore";
import {
  __resetCliLoginStoreForTests,
  openGeminiLogin,
  useCliLoginStore,
} from "../../src/stores/cliLoginStore";
import { useGeminiAccountStore } from "../../src/stores/geminiAccountStore";
import { useUiStore } from "../../src/stores/uiStore";
import { useComposerStore } from "../../src/stores/composerStore";
import { usePaneMetadataStore } from "../../src/stores/paneMetadataStore";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import { noteHumanSent } from "../../src/lib/humanSent";
import { sampleSeat } from "../helpers/sampleSeat";
import { getClosedPaneCount } from "../../src/stores/closedPaneStore";
import { resumeLayoutAfterQuitCancel, stopNewLayoutOperations } from "../../src/lib/layoutQuit";
import { useDashboardViewStore } from "../../src/stores/dashboardViewStore";
import { useWorkspaceLayoutStore } from "../../src/stores/workspaceLayoutStore";
import { useWorkspaceListStore } from "../../src/stores/workspaceListStore";

const workspaceId = "workspace";
const paneId = "pane";
const hostTabId = "tab-host";
const hostSessionId = "session-host";
const loginId = "login-1";

const profile: CliAccountProfile = {
  id: "claude-a",
  provider: "claude",
  label: "A",
  email: "a@example.test",
  identity_key: "a",
  plan: "max",
  org_name: null,
  captured_at: "2026-01-01T00:00:00Z",
  last_switched_at: null,
  needs_relogin: false,
};

const snapshot: CliAccountsSnapshot = {
  profiles: [profile],
  live: [],
  active: { claude: null, codex: null, grok: null },
  orphans: [],
  backup_root: "backups",
  generated_at: "2026-01-01T00:00:00Z",
};

const loginSession: CliLoginSession = {
  login_id: loginId,
  provider: "claude",
  command: "claude",
  args: [],
  env: { CLAUDE_CONFIG_DIR: "C:\\staging\\login-1" },
  staging_dir: "C:\\staging\\login-1",
};

function workspace(): Workspace {
  const tab: PaneTab = {
    id: hostTabId,
    sessionId: hostSessionId,
    agentId: "shell-starter",
    type: "terminal",
  };
  const pane: Pane = {
    id: paneId,
    agentId: tab.agentId,
    sessionId: tab.sessionId,
    tabs: [tab],
    activeTabId: tab.id,
  };
  return {
    id: workspaceId,
    name: "Workspace",
    gridTemplateId: "1x1",
    status: "running",
    createdAt: 1,
    panes: [pane],
    splitColumns: [[paneId]],
  };
}

function currentTabs(): PaneTab[] {
  return useWorkspaceListStore.getState().workspaces[0]?.panes[0]?.tabs ?? [];
}

function liveSessionIds(): Set<string> {
  const ids = new Set<string>();
  for (const ws of useWorkspaceListStore.getState().workspaces) {
    for (const pane of ws.panes) for (const tab of pane.tabs) ids.add(tab.sessionId);
  }
  return ids;
}

function loginTab(): PaneTab | undefined {
  return currentTabs().find((tab) => tab.id !== hostTabId);
}

async function startClaudeLogin(): Promise<void> {
  await useCliLoginStore.getState().start("claude", "new");
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.beginCliLogin.mockResolvedValue(loginSession);
  mocks.listCliAccounts.mockResolvedValue(snapshot);
  useWorkspaceListStore.setState({
    workspaces: [workspace()],
    activeWorkspaceId: workspaceId,
    lastActivePaneByWorkspace: {},
  });
  useUiStore.setState({ activePaneId: hostSessionId, focusRevision: 0 });
  __resetCliAccountStoreForTests();
  __resetCliLoginStoreForTests();
});

it("L12b opens a Codex home login from account management with no existing workspace", async () => {
  useWorkspaceListStore.setState({ workspaces: [], activeWorkspaceId: null });
  mocks.beginCliLogin.mockResolvedValue({ ...loginSession, provider: "codex" });
  await useCliLoginStore.getState().startAccountHome("codex", "codex-fixture");
  expect(useCliLoginStore.getState().byProvider.codex?.stage).toBe("waiting");
  expect(currentTabs().some(tab => tab.launchEnv?.MYCMUX_CLI_LOGIN_ID === loginId)).toBe(true);
});

it("does not open a shared agy login when the backend refuses a test profile", async () => {
  mocks.checkGeminiLogin.mockRejectedValueOnce("Gemini account switching is disabled while a test profile is active");
  expect(await openGeminiLogin()).toBe(false);
  expect(loginTab()).toBeFalsy();
  expect(mocks.pushToast).toHaveBeenCalledWith("試用版では Gemini にログインし直せません。", "error");
});

it("L12b brings the agy tab in front of the dashboard and workspace setup", async () => {
  useDashboardViewStore.setState({ open: true });
  useUiStore.getState().setWorkspaceSetupVisible(true);
  expect(await openGeminiLogin()).toBe(true);
  expect(useDashboardViewStore.getState().open).toBe(false);
  expect(useUiStore.getState().workspaceSetupVisible).toBe(false);
  expect(loginTab()?.launchEnv).toEqual({ MYCMUX_LAUNCH_TARGET: "agy" });
  expect(useUiStore.getState().activePaneId).toBe(loginTab()?.sessionId);
});

describe("cliLoginStore.start", () => {
  it("refuses to start while the provider is already busy", async () => {
    useCliAccountStore.getState().setLoginBusy("claude", "capture:claude");

    await startClaudeLogin();

    expect(mocks.beginCliLogin).not.toHaveBeenCalled();
    expect(useCliLoginStore.getState().byProvider.claude).toBeNull();
    expect(currentTabs()).toHaveLength(1);
  });

  it("opens the backend-supplied command as an ephemeral tab of an existing pane", async () => {
    await startClaudeLogin();

    expect(mocks.beginCliLogin).toHaveBeenCalledWith("claude", "new", undefined);
    // One pane still: a pane made only of ephemeral tabs would vanish from the
    // saved layout and take its column with it.
    expect(useWorkspaceListStore.getState().workspaces[0].panes).toHaveLength(1);
    const tab = loginTab();
    expect(tab).toBeDefined();
    expect(tab?.ephemeral).toBe(true);
    expect(tab?.commandArgv).toBeUndefined();
    expect(tab?.launchEnv).toEqual({ MYCMUX_CLI_LOGIN_ID: loginId });
    expect(tab?.launchEnv).not.toHaveProperty("CLAUDE_CONFIG_DIR");
    expect(tab?.cwd).toBe("C:\\Users\\test");
    expect(tab?.label).toBe("Claude Code ログイン");

    const entry = useCliLoginStore.getState().byProvider.claude;
    expect(entry?.stage).toBe("waiting");
    expect(entry?.loginId).toBe(loginId);
    expect(entry?.sessionId).toBe(tab?.sessionId);
    expect(useCliAccountStore.getState().busyByProvider.claude).toBe("login:claude");
  });

  it("releases the provider and reports the code when the backend refuses", async () => {
    mocks.beginCliLogin.mockRejectedValueOnce(
      new Error("cli_account.error.login_already_running"),
    );

    await startClaudeLogin();

    expect(mocks.pushToast).toHaveBeenCalledWith(
      expect.stringContaining("すでに進行中"),
      "error",
    );
    expect(useCliAccountStore.getState().busyByProvider.claude).toBeNull();
    expect(useCliLoginStore.getState().byProvider.claude).toBeNull();
  });

  it("labels a re-login tab and forwards the profile it must match", async () => {
    await useCliLoginStore.getState().start("claude", "reauth", profile.id);

    expect(mocks.beginCliLogin).toHaveBeenCalledWith("claude", "reauth", profile.id);
    expect(loginTab()?.label).toBe("Claude Code 再ログイン");
  });
});

describe("cliLoginStore events", () => {
  it.each(["claude", "codex", "grok"] as const)("still cleans up a completed %s login without a prompt", async provider => {
    mocks.beginCliLogin.mockResolvedValueOnce({ ...loginSession, provider });
    const store = useCliLoginStore.getState();
    expect(await store.start(provider, "new")).toBe(true);
    const tab = loginTab()!;
    usePaneMetadataStore.getState().setLiveAgent(tab.sessionId, provider, true);
    await store.handleCompleted({ login_id: loginId, profile: { ...profile, provider }, updated_existing: true });
    expect(mocks.confirmDialog).not.toHaveBeenCalled();
    expect(mocks.killSession).toHaveBeenCalledExactlyOnceWith(tab.sessionId);
    expect(liveSessionIds()).toEqual(new Set([hostSessionId]));
  });

  it("refreshes accounts and usage, closes the tab and frees the provider on completion", async () => {
    await startClaudeLogin();
    const sessionId = loginTab()?.sessionId;

    await useCliLoginStore
      .getState()
      .handleCompleted({ login_id: loginId, profile, updated_existing: false });

    expect(mocks.listCliAccounts).toHaveBeenCalled();
    expect(mocks.usageFetch).toHaveBeenCalled();
    expect(mocks.pushToast).toHaveBeenCalledWith("「A」を登録しました。", "info",
      expect.objectContaining({ label: "このアカウントをタブ用にも登録" }));
    expect(liveSessionIds().has(sessionId ?? "")).toBe(false);
    expect(useCliAccountStore.getState().busyByProvider.claude).toBeNull();
    expect(useCliLoginStore.getState().byProvider.claude).toBeNull();
    // The provider must already be free when the switch offer appears, or
    // switchTo would refuse it.
    expect(mocks.confirmDialog).not.toHaveBeenCalled();
    expect(mocks.setFocus).not.toHaveBeenCalled();
    expect(mocks.pushToast).toHaveBeenCalledWith(
      expect.stringContaining("A"), "warning",
      expect.objectContaining({ label: "切り替える", run: expect.any(Function) }),
      undefined, 60_000,
    );
  });

  it("releases completed login for another Claude switch while Gemini HTTP is pending", async () => {
    await startClaudeLogin();
    let releaseGemini!: () => void;
    const gemini = new Promise<void>((resolve) => { releaseGemini = resolve; });
    mocks.usageFetch.mockImplementation((_, apiCommand, options) => {
      return apiCommand === "account.switch" || options?.afterSwitch ? Promise.resolve() : gemini;
    });
    const otherProfile = { ...profile, id: "claude-b", identity_key: "b" };
    const switched = { profile: otherProfile, wrote_back_to: null, backup_dir: "backup", warnings: [] };
    mocks.switchCliAccount.mockResolvedValueOnce(switched);

    const pendingPoll = mocks.usageFetch();
    const complete = useCliLoginStore.getState().handleCompleted({ login_id: loginId, profile, updated_existing: false });
    try {
      await vi.waitFor(() => expect(mocks.listCliAccounts).toHaveBeenCalled());
      await vi.waitFor(() => expect(useCliAccountStore.getState().busyByProvider.claude).toBeNull());
      expect(mocks.usageFetch).toHaveBeenCalledWith(false, undefined, { afterSwitch: true });
      await expect(useCliAccountStore.getState().switchTo("claude", otherProfile.id)).resolves.toEqual(switched);
    } finally {
      releaseGemini();
      await Promise.all([complete, pendingPoll]);
      mocks.usageFetch.mockImplementation(() => Promise.resolve());
      mocks.switchCliAccount.mockReset();
    }
  });

  it("uses the shared dialog for a clicked switch confirmation and coalesces double clicks", async () => {
    await startClaudeLogin();
    const switchTo = vi.spyOn(useCliAccountStore.getState(), "switchTo").mockResolvedValue(null);
    mocks.confirmDialog.mockResolvedValueOnce(true);
    await useCliLoginStore.getState().handleCompleted({ login_id: loginId, profile, updated_existing: false });
    const action = mocks.pushToast.mock.calls.find((call) => call[2]?.label === "切り替える")![2];
    action.run(); action.run();
    await vi.waitFor(() => expect(switchTo).toHaveBeenCalledExactlyOnceWith("claude", profile.id), { timeout: 10_000 });
    expect(mocks.confirmDialog).toHaveBeenCalledOnce();
    expect(mocks.show).not.toHaveBeenCalled();
    expect(mocks.setFocus).not.toHaveBeenCalled();
  });

  it("leaves the account unchanged when the clicked switch confirmation is declined", async () => {
    await startClaudeLogin();
    const switchTo = vi.spyOn(useCliAccountStore.getState(), "switchTo").mockResolvedValue(null);
    await useCliLoginStore.getState().handleCompleted({ login_id: loginId, profile, updated_existing: false });
    const action = mocks.pushToast.mock.calls.find((call) => call[2]?.label === "切り替える")![2];
    action.run();
    await vi.waitFor(() => expect(mocks.confirmDialog).toHaveBeenCalledOnce(), { timeout: 10_000 });
    expect(switchTo).not.toHaveBeenCalled();
  });

  it("says the registration was updated when the profile already existed", async () => {
    await startClaudeLogin();

    await useCliLoginStore
      .getState()
      .handleCompleted({ login_id: loginId, profile, updated_existing: true });

    expect(mocks.pushToast).toHaveBeenCalledWith("「A」の登録を更新しました。", "info", undefined);
  });

  it("closes the tab and frees the provider on failure", async () => {
    await startClaudeLogin();
    const sessionId = loginTab()?.sessionId;

    useCliLoginStore
      .getState()
      .handleFailed({ login_id: loginId, code: "cli_account.error.login_timeout" });

    expect(mocks.pushToast).toHaveBeenCalledWith(
      expect.stringContaining("制限時間内にログインが完了しませんでした"),
      "error",
    );
    expect(liveSessionIds().has(sessionId ?? "")).toBe(false);
    expect(useCliAccountStore.getState().busyByProvider.claude).toBeNull();
    expect(useCliLoginStore.getState().byProvider.claude).toBeNull();
  });

  it("keeps the tab and the reservation on an identity mismatch", async () => {
    await startClaudeLogin();
    const sessionId = loginTab()?.sessionId;

    useCliLoginStore
      .getState()
      .handleIdentityMismatch({ login_id: loginId, email: "other@example.test" });

    expect(mocks.pushToast).toHaveBeenCalledWith(
      expect.stringContaining("other@example.test"),
      "warning",
    );
    expect(liveSessionIds().has(sessionId ?? "")).toBe(true);
    expect(useCliAccountStore.getState().busyByProvider.claude).toBe("login:claude");
    expect(useCliLoginStore.getState().byProvider.claude?.stage).toBe("waiting");
  });

  it("ignores events belonging to another login", async () => {
    await startClaudeLogin();

    useCliLoginStore
      .getState()
      .handleFailed({ login_id: "someone-else", code: "cli_account.error.login_timeout" });

    expect(mocks.pushToast).not.toHaveBeenCalled();
    expect(useCliAccountStore.getState().busyByProvider.claude).toBe("login:claude");
  });
});

describe("cliLoginStore tab lifetime", () => {
  it("cancels the backend watch when the login tab is closed by hand", async () => {
    await startClaudeLogin();
    const tabId = loginTab()?.id ?? "";

    useWorkspaceLayoutStore.getState().removeTabFromPane(workspaceId, paneId, tabId);
    useCliLoginStore.getState().handleTabsChanged(liveSessionIds());

    expect(mocks.cancelCliLogin).toHaveBeenCalledWith(loginId);
    expect(useCliAccountStore.getState().busyByProvider.claude).toBeNull();
    expect(useCliLoginStore.getState().byProvider.claude).toBeNull();
  });

  it("leaves a running login alone while its tab is still open", async () => {
    await startClaudeLogin();

    useCliLoginStore.getState().handleTabsChanged(liveSessionIds());

    expect(mocks.cancelCliLogin).not.toHaveBeenCalled();
    expect(useCliLoginStore.getState().byProvider.claude?.stage).toBe("waiting");
  });

  it("cancels the backend watch and closes the tab when the user aborts", async () => {
    await startClaudeLogin();
    const sessionId = loginTab()?.sessionId;

    await useCliLoginStore.getState().cancel("claude");

    expect(mocks.cancelCliLogin).toHaveBeenCalledWith(loginId);
    expect(liveSessionIds().has(sessionId ?? "")).toBe(false);
    expect(useCliAccountStore.getState().busyByProvider.claude).toBeNull();
    // The cancellation event that follows must not raise a second toast.
    useCliLoginStore
      .getState()
      .handleFailed({ login_id: loginId, code: "cli_account.error.login_cancelled" });
    expect(mocks.pushToast).not.toHaveBeenCalled();
  });
});

it("does not close the next Codex home login when an older completion refresh finishes", async () => {
  const oldLogin = { ...loginSession, provider: "codex" as const };
  const nextLogin = { ...oldLogin, login_id: "home-login-fixture" };
  mocks.beginCliLogin.mockResolvedValueOnce(oldLogin).mockResolvedValueOnce(nextLogin);
  const store = useCliLoginStore.getState();
  expect(await store.start("codex", "new")).toBe(true);
  let finishRefresh!: (value: CliAccountsSnapshot) => void;
  mocks.listCliAccounts.mockImplementationOnce(() => new Promise(resolve => { finishRefresh = resolve; }));
  const completed = store.handleCompleted({
    login_id: loginId, profile: { ...profile, id: "codex-a", provider: "codex" }, updated_existing: false,
  });
  expect(finishRefresh).toBeDefined();
  useWorkspaceLayoutStore.getState().removeTabFromPane(workspaceId, paneId, loginTab()!.id);
  store.handleTabsChanged(liveSessionIds());
  expect(await store.startAccountHome("codex", "codex-a")).toBe(true);
  const next = loginTab()!;
  expect(next.launchEnv?.MYCMUX_CLI_LOGIN_ID).toBe(nextLogin.login_id);
  finishRefresh(snapshot);
  await completed;
  expect(currentTabs()).toContain(next);
  expect(useCliLoginStore.getState().byProvider.codex?.loginId).toBe(nextLogin.login_id);
  expect(useCliAccountStore.getState().busyByProvider.codex).toBe("login:codex");
  expect(mocks.killSession).not.toHaveBeenCalledWith(next.sessionId);
});

it("completes a Codex home login while the separate Grok home login and tab stay active", async () => {
  const codex = { ...loginSession, login_id: "codex-home-fixture", provider: "codex" as const };
  const grok = { ...loginSession, login_id: "grok-home-fixture", provider: "grok" as const };
  mocks.beginCliLogin.mockResolvedValueOnce(codex).mockResolvedValueOnce(grok);
  const store = useCliLoginStore.getState();
  expect(await store.startAccountHome("codex", "codex-a")).toBe(true);
  expect(await store.startAccountHome("grok", "grok-a")).toBe(true);
  const sessions = useCliLoginStore.getState().byProvider;
  const payload = { login_id: codex.login_id, profile: { ...profile, id: "codex-a", provider: "codex" as const },
    updated_existing: true, purpose: { kind: "account_home" as const, profile_id: "codex-a" } };
  await store.handleCompleted(payload);
  expect(useCliLoginStore.getState().byProvider).toMatchObject({
    codex: null, grok: { loginId: grok.login_id, stage: "waiting", sessionId: sessions.grok?.sessionId },
  });
  expect(useCliAccountStore.getState().busyByProvider).toMatchObject({ codex: null, grok: "login:grok" });
  expect(liveSessionIds().has(sessions.grok!.sessionId!)).toBe(true);
  expect(mocks.killSession).toHaveBeenCalledExactlyOnceWith(sessions.codex?.sessionId);
});

describe("Gemini login tab", () => {
  const accounts = (email: string | null, error: string | null = null, present = email !== null) => ({
    profiles: [],
    live: { present, email, matched_profile_id: email && `gemini-${email}`, error },
    supported: true,
  });
  const announced = () => mocks.pushToast.mock.calls.filter(([message]) => String(message).startsWith("Gemini に"));
  const poll = () => vi.advanceTimersByTimeAsync(5_000);

  beforeEach(() => {
    vi.useFakeTimers();
    mocks.listGeminiAccounts.mockReset();
  });
  afterEach(() => { vi.useRealTimers(); });

  it("announces the new account once, refreshes usage and offers to close the tab", async () => {
    mocks.listGeminiAccounts.mockResolvedValue(accounts("a@example.test"));
    await openGeminiLogin();
    const sessionId = loginTab()!.sessionId;
    expect(loginTab()?.label).toBe("Gemini ログイン (一時)");
    await poll();
    expect(announced()).toEqual([]);

    mocks.listGeminiAccounts.mockResolvedValue(accounts("b@example.test"));
    await poll();
    expect(announced()).toHaveLength(1);
    expect(announced()[0][0]).toContain("b@example.test");
    expect(mocks.usageFetch).toHaveBeenCalledWith(true);
    expect(liveSessionIds().has(sessionId)).toBe(true);
    const reads = mocks.listGeminiAccounts.mock.calls.length;
    await poll();
    expect(mocks.listGeminiAccounts).toHaveBeenCalledTimes(reads);

    await announced()[0][2].run();
    expect(mocks.confirmDialog).not.toHaveBeenCalled();
    expect(liveSessionIds().has(sessionId)).toBe(false);
  });

  async function signIn() {
    mocks.listGeminiAccounts.mockResolvedValueOnce(accounts(null)).mockResolvedValue(accounts("a@example.test"));
    await openGeminiLogin();
    await poll();
    const tab = loginTab()!;
    const action = announced()[0][2];
    expect(action.label).toBe("タブを閉じる");
    return { tab, close: action.run as () => Promise<void> };
  }

  it("asks after someone writes to the login tab even without a live process report", async () => {
    const { tab, close } = await signIn();
    noteHumanSent(tab.sessionId);
    await close();
    expect(mocks.confirmDialog).toHaveBeenCalledOnce();
    expect(mocks.killSession).not.toHaveBeenCalled();
    expect(loginTab()).toEqual(tab);

    mocks.confirmDialog.mockResolvedValueOnce(true);
    await close();
    expect(mocks.killSession).toHaveBeenCalledExactlyOnceWith(tab.sessionId);
    expect(liveSessionIds().has(tab.sessionId)).toBe(false);
  });

  it.each([
    ["a reply", sampleSeat("working")],
    ["a turn awaiting input", sampleSeat("needs_answer", { turn_active: true })],
    ["background work", sampleSeat("background")],
    ["a command left after the reply", sampleSeat("ended", { work: { count: 1, shown: 0, kinds: [] } })],
  ] as const)("asks before stopping %s even if the last process report still says shell", async (_, seat) => {
    const { tab, close } = await signIn();
    const { seatBySession } = useSessionAttentionStore.getState();
    useSessionAttentionStore.setState({ seatBySession: { ...seatBySession, [tab.sessionId]: seat } });
    usePaneMetadataStore.getState().setMetadata(tab.sessionId, { processIsShell: true });
    try {
      await close();
      expect(mocks.confirmDialog).toHaveBeenCalledOnce();
      expect(mocks.killSession).not.toHaveBeenCalled();
      expect(loginTab()).toEqual(tab);
    } finally {
      useSessionAttentionStore.setState({ seatBySession });
      usePaneMetadataStore.getState().removeMetadata(tab.sessionId);
    }
  });

  it("asks before stopping a live Gemini tab and keeps its draft on cancellation", async () => {
    const { tab, close } = await signIn();
    usePaneMetadataStore.getState().setLiveAgent(tab.sessionId, "agy", true);
    useComposerStore.getState().setDraft(tab.sessionId, "half written");
    try {
      await close();
      expect(mocks.confirmDialog).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/稼働中[\s\S]*下書き/), expect.objectContaining({ cancelLabel: "キャンセル" }),
      );
      expect(loginTab()).toEqual(tab);
      expect(useComposerStore.getState().draftBySession[tab.sessionId]).toBe("half written");
      expect(mocks.killSession).not.toHaveBeenCalled();
    } finally {
      useComposerStore.getState().clearDraft(tab.sessionId);
      usePaneMetadataStore.getState().removeMetadata(tab.sessionId);
    }
  });

  it("closes the confirmed login tab in its current workspace once without an undo entry", async () => {
    const { tab, close } = await signIn();
    const moved = workspace();
    moved.id = "destination";
    moved.panes[0].id = "destination-pane";
    moved.panes[0].tabs = [{ ...moved.panes[0].tabs[0], id: "sibling", sessionId: "sibling-session" }, tab];
    moved.panes[0].activeTabId = tab.id;
    moved.panes[0].sessionId = tab.sessionId;
    moved.splitColumns = [["destination-pane"]];
    useWorkspaceListStore.setState({ workspaces: [workspace(), moved] });
    usePaneMetadataStore.getState().setLiveAgent(tab.sessionId, "agy", true);
    mocks.confirmDialog.mockResolvedValueOnce(true);
    const before = getClosedPaneCount();
    await Promise.all([close(), close()]);
    expect(mocks.confirmDialog).toHaveBeenCalledOnce();
    expect(mocks.killSession).toHaveBeenCalledExactlyOnceWith(tab.sessionId);
    expect(liveSessionIds()).toEqual(new Set([hostSessionId, "sibling-session"]));
    expect(getClosedPaneCount()).toBe(before);
  });

  it("explains why the last login tab cannot close", async () => {
    const { tab, close } = await signIn();
    useWorkspaceLayoutStore.getState().removeTabFromPane(workspaceId, paneId, hostTabId);
    await close();
    expect(currentTabs()).toEqual([tab]);
    expect(mocks.killSession).not.toHaveBeenCalled();
    expect(mocks.pushToast.mock.calls.at(-1)?.[0]).toContain("最後のタブ");
  });

  it("leaves other tabs alone if the login tab is no longer in this window", async () => {
    const { tab, close } = await signIn();
    useWorkspaceLayoutStore.getState().removeTabFromPane(workspaceId, paneId, tab.id);
    await close();
    expect(liveSessionIds()).toEqual(new Set([hostSessionId]));
    expect(mocks.killSession).not.toHaveBeenCalled();
    expect(mocks.pushToast.mock.calls.at(-1)?.[0]).toContain("ウィンドウ");
  });

  it("does not suggest a destination when the login tab was already closed", async () => {
    const { tab, close } = await signIn();
    const { closePaneOperation } = await import("../../src/lib/paneCloseOperation");
    const result = await closePaneOperation({ kind: "tab", workspaceId, paneId, tabId: tab.id }, "ui");
    expect(result.status).toBe("closed");
    await close();
    expect(mocks.pushToast).toHaveBeenLastCalledWith("このウィンドウには、ログインのタブがもうありません。", "warning");
    expect(mocks.killSession).toHaveBeenCalledExactlyOnceWith(tab.sessionId);
    expect(liveSessionIds()).toEqual(new Set([hostSessionId]));
  });

  it("does not stop a replacement that took the tab id while confirming", async () => {
    const { tab, close } = await signIn();
    usePaneMetadataStore.getState().setLiveAgent(tab.sessionId, "agy", true);
    mocks.confirmDialog.mockImplementationOnce(async () => {
      const changed = workspace();
      changed.panes[0].tabs.push({ ...tab, sessionId: "replacement" });
      useWorkspaceListStore.setState({ workspaces: [changed] });
      return true;
    });
    await close();
    expect(mocks.killSession).not.toHaveBeenCalled();
    usePaneMetadataStore.getState().removeMetadata(tab.sessionId);
    expect(liveSessionIds()).toEqual(new Set([hostSessionId, "replacement"]));
    expect(mocks.pushToast.mock.calls.at(-1)?.[0]).toContain("ウィンドウ");
  });

  it("offers the login action again if quitting was in progress", async () => {
    const { tab, close } = await signIn();
    await stopNewLayoutOperations();
    try {
      await close();
      expect(mocks.killSession).not.toHaveBeenCalled();
      expect(loginTab()).toEqual(tab);
    } finally {
      resumeLayoutAfterQuitCancel();
    }
    const retry = mocks.pushToast.mock.calls.at(-1)!;
    expect(retry[0]).toContain("終了の準備");
    expect(retry[2].label).toBe("タブを閉じる");
    await retry[2].run();
    expect(mocks.killSession).toHaveBeenCalledExactlyOnceWith(tab.sessionId);
  });

  it("offers another try when the only sibling is already closing", async () => {
    const { tab, close } = await signIn();
    const { closePaneOperation } = await import("../../src/lib/paneCloseOperation");
    let cancel!: (answer: boolean) => void;
    mocks.confirmDialog.mockReturnValueOnce(new Promise<boolean>(resolve => { cancel = resolve; }));
    useComposerStore.getState().setDraft(hostSessionId, "keep");
    const other = closePaneOperation({ kind: "tab", workspaceId, paneId, tabId: hostTabId }, "ui");
    try {
      await close();
      expect(mocks.killSession).not.toHaveBeenCalled();
      expect(loginTab()).toEqual(tab);
    } finally {
      cancel(false);
      await other;
      useComposerStore.getState().clearDraft(hostSessionId);
    }
    const retry = mocks.pushToast.mock.calls.at(-1)!;
    expect(retry[0]).toContain("閉じている");
    expect(retry[2].label).toBe("タブを閉じる");
    await retry[2].run();
    expect(mocks.killSession).toHaveBeenCalledExactlyOnceWith(tab.sessionId);
  });

  it("offers another try when a draft appears during trial close confirmation", async () => {
    const { tab, close } = await signIn();
    const wire = await import("../../src/lib/agentWireProduct");
    vi.spyOn(wire, "agentWireTrialBoot").mockReturnValue({ runningEnabled: true, generation: "test" });
    vi.spyOn(wire, "prepareTrialClose").mockResolvedValue({
      operation: "login", phase: "confirm", targets: [], trialTabs: [], trialTargets: [],
    });
    const cancel = vi.spyOn(wire, "cancelTrialClose").mockResolvedValue(undefined);
    usePaneMetadataStore.getState().setLiveAgent(tab.sessionId, "agy", true);
    mocks.confirmDialog.mockImplementationOnce(async () => {
      useComposerStore.getState().setDraft(tab.sessionId, "new draft");
      return true;
    });
    try {
      await close();
      expect(cancel).toHaveBeenCalledWith("login");
      expect(mocks.killSession).not.toHaveBeenCalled();
      expect(loginTab()).toEqual(tab);
      expect(useComposerStore.getState().draftBySession[tab.sessionId]).toBe("new draft");
      const retry = mocks.pushToast.mock.calls.at(-1)!;
      expect(retry[0]).toContain("タブの状態が変わったか");
      expect(retry[0]).toContain("もう一度");
      expect(retry[2].label).toBe("タブを閉じる");
    } finally {
      useComposerStore.getState().clearDraft(tab.sessionId);
      usePaneMetadataStore.getState().removeMetadata(tab.sessionId);
    }
  });

  it("keeps the login tab and shows the standard retry if stopping fails", async () => {
    const { tab, close } = await signIn();
    mocks.killSession.mockRejectedValueOnce(new Error("denied"));
    await close();
    expect(loginTab()).toEqual(tab);
    const failure = mocks.pushToast.mock.calls.at(-1)!;
    expect(failure[0]).toContain("終了できなかった");
    expect(failure[2].label).toBe("もう一度閉じる");
  });

  it("waits for a readable baseline and announces only the later account change", async () => {
    mocks.listGeminiAccounts
      .mockResolvedValueOnce(accounts(null, "read failed"))
      .mockResolvedValue(accounts("a@example.test"));
    await openGeminiLogin();
    await poll();
    expect(announced()).toEqual([]);

    mocks.listGeminiAccounts.mockResolvedValue(accounts("b@example.test"));
    await poll();
    await poll();
    expect(announced()).toHaveLength(1);
    expect(announced()[0][0]).toContain("b@example.test");
  });

  it("keeps a known account across an unreadable poll", async () => {
    mocks.listGeminiAccounts.mockResolvedValue(accounts("a@example.test"));
    await openGeminiLogin();
    mocks.listGeminiAccounts.mockResolvedValueOnce(accounts(null, "read failed"));
    await poll();
    await poll();
    expect(announced()).toEqual([]);
  });

  it.each([
    ["signing out first", accounts(null)],
    ["an unusable saved sign-in", accounts(null, "cli_account.error.gemini_identity_invalid", true)],
  ])("announces a sign-in that follows %s", async (_name, before) => {
    mocks.listGeminiAccounts.mockResolvedValue(before);
    await openGeminiLogin();
    await poll();
    mocks.listGeminiAccounts.mockResolvedValue(accounts("a@example.test"));
    await poll();
    expect(announced()).toHaveLength(1);
  });

  it("does not take a switch made in the settings for a sign-in", async () => {
    mocks.listGeminiAccounts.mockResolvedValue(accounts("a@example.test"));
    await openGeminiLogin();
    await poll();
    useGeminiAccountStore.setState({ lastSwitch: {} as never });
    mocks.listGeminiAccounts.mockResolvedValue(accounts("b@example.test"));
    await poll();
    await poll();
    expect(announced()).toEqual([]);
    mocks.listGeminiAccounts.mockResolvedValue(accounts("c@example.test"));
    await poll();
    expect(announced()).toHaveLength(1);
    useGeminiAccountStore.setState({ lastSwitch: null });
  });

  it("stops reading once the tab is closed", async () => {
    mocks.listGeminiAccounts.mockResolvedValue(accounts(null));
    await openGeminiLogin();
    await poll();
    useWorkspaceLayoutStore.getState().removeTabFromPane(workspaceId, paneId, loginTab()!.id);
    await poll();
    const reads = mocks.listGeminiAccounts.mock.calls.length;
    await poll();
    expect(mocks.listGeminiAccounts).toHaveBeenCalledTimes(reads);
  });
});
