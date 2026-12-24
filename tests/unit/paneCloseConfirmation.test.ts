import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Pane } from "../../src/types";

const confirmDialog = vi.fn(async () => true);
const mockedStore = vi.hoisted(() => ({
  metadata: {} as Record<string, { processIsShell?: boolean; outputActive?: boolean }>,
}));
vi.mock("../../src/lib/appConfirmation", () => ({ cancelAppConfirmations: vi.fn(() => false), confirm: confirmDialog }));
vi.mock("../../src/stores/paneMetadataStore", () => ({
  usePaneMetadataStore: { getState: () => mockedStore },
}));

const { confirmPaneClose } = await import("../../src/lib/paneCloseConfirmation");
const { useComposerStore } = await import("../../src/stores/composerStore");
const { DASHBOARD_INBOX_COLUMN_ID } = await import("../../src/stores/dashboardViewStore");

function idlePane(): Pane {
  const tabs = [{ id: "t1", sessionId: "session-t1", agentId: "shell", label: "shell" }];
  return { id: "pane-1", agentId: "shell", sessionId: "session-t1", tabs, activeTabId: "t1" };
}

function cohabitingAgentPane(): Pane {
  const tabs = [
    { id: "t1", sessionId: "session-t1", agentId: "shell", label: "shell" },
    { id: "t2", sessionId: "session-t2", agentId: "shell", label: "codex", agentKind: "codex" as const },
  ];
  return { id: "pane-2", agentId: "shell", sessionId: "session-t1", tabs, activeTabId: "t1" };
}

function activeAgentPane(): Pane {
  const tabs = [{ id: "t2", sessionId: "session-t2", agentId: "shell", label: "codex", agentKind: "codex" as const }];
  return { id: "pane-2", agentId: "shell", sessionId: "session-t2", tabs, activeTabId: "t2" };
}

describe("confirmPaneClose", () => {
  beforeEach(() => {
    confirmDialog.mockClear();
    confirmDialog.mockResolvedValue(true);
    mockedStore.metadata = {};
  });

  it("closes a pane holding nothing live without asking", async () => {
    await expect(confirmPaneClose([idlePane()], "pane")).resolves.toBe(true);
    expect(confirmDialog).not.toHaveBeenCalled();
  });

  it("asks before closing a pane whose active tab is an agent", async () => {
    await expect(confirmPaneClose([activeAgentPane()], "pane")).resolves.toBe(true);
    expect(confirmDialog).toHaveBeenCalledOnce();
  });

  it("uses the agent wording for a cohabiting live agent tab", async () => {
    await expect(confirmPaneClose([cohabitingAgentPane()], "pane")).resolves.toBe(true);
    expect(confirmDialog).toHaveBeenCalledOnce();
    expect(confirmDialog.mock.calls[0][0]).toBe("実行中のエージェントのタブが 1 個あります。対象のタブをまとめて閉じますか？");
    expect(confirmDialog.mock.calls[0][1]).toMatchObject({ okLabel: "終了", cancelLabel: "キャンセル" });
    expect(confirmDialog.mock.calls[0][1].title).toBe("このタブと裏のタブ 1 個を閉じます");
  });

  it("counts all background tabs, including idle tabs, rather than only live agents", async () => {
    const pane = cohabitingAgentPane();
    pane.tabs.push(
      { id: "t3", sessionId: "session-t3", agentId: "shell", label: "idle-1" },
      { id: "t4", sessionId: "session-t4", agentId: "shell", label: "idle-2" },
    );
    await expect(confirmPaneClose([pane], "pane", { targetKind: "pane" })).resolves.toBe(true);
    expect(confirmDialog.mock.calls[0][1].title).toBe("このタブと裏のタブ 3 個を閉じます");
    expect(confirmDialog.mock.calls[0][0]).toBe("実行中のエージェントのタブが 1 個あります。対象のタブをまとめて閉じますか？");
  });

  it("uses the zero-background title for a whole container holding one live tab", async () => {
    await expect(confirmPaneClose([activeAgentPane()], "pane", { targetKind: "pane" })).resolves.toBe(true);
    expect(confirmDialog.mock.calls[0][1].title).toBe("このタブを閉じます");
  });

  it("names a selected bulk close and counts only its selected preflight tabs", async () => {
    const first = activeAgentPane();
    const second = idlePane();
    await expect(confirmPaneClose([first, second], "pane", { targetKind: "tabs" })).resolves.toBe(true);
    expect(confirmDialog.mock.calls[0][1].title).toBe("選択したタブ 2 個を閉じます");
    expect(confirmDialog.mock.calls[0][0]).toBe("実行中のエージェントのタブが 1 個あります。対象のタブをまとめて閉じますか？");
  });

  it("distinguishes a one-tab selection from the single-session operation", async () => {
    await expect(confirmPaneClose([activeAgentPane()], "pane", { targetKind: "tabs" })).resolves.toBe(true);
    expect(confirmDialog.mock.calls[0][1].title).toBe("選択したタブ 1 個を閉じます");
    confirmDialog.mockClear();
    await expect(confirmPaneClose([activeAgentPane()], "tab", { targetKind: "tab" })).resolves.toBe(true);
    expect(confirmDialog.mock.calls[0][1].title).toBe("このタブを閉じます");
  });

  it("uses the existing wording for a busy non-agent tab", async () => {
    mockedStore.metadata = {
      "session-t1": { processIsShell: false, outputActive: true },
    };
    await expect(confirmPaneClose([idlePane()], "pane")).resolves.toBe(true);
    expect(confirmDialog).toHaveBeenCalledOnce();
    expect(confirmDialog.mock.calls[0][0]).toContain("稼働中のタブが 1 個あります");
  });

  // A workspace close has always been confirmed. Reusing the pane rule here
  // would silently drop that prompt whenever no tab happened to look busy.
  it("asks before a workspace close even when no tab looks busy", async () => {
    await expect(confirmPaneClose([idlePane()], "workspace", { workspaceName: "開発" })).resolves.toBe(true);
    expect(confirmDialog).toHaveBeenCalledOnce();
    const [body, options] = confirmDialog.mock.calls[0];
    expect(body).toContain("開発");
    expect(options.title).toBe("このワークスペースを閉じます");
  });

  // Closing the last window is quitting, and everything comes back next
  // launch; closing one of several ends the work in it. The question has to
  // say which one it is asking.
  it("says the work comes back when the window being closed is the last one", async () => {
    await expect(confirmPaneClose([idlePane()], "window", { peerWindowCount: 0 })).resolves.toBe(true);
    const [body, options] = confirmDialog.mock.calls[0];
    expect(options.title).toBe("mycmux を終了します");
    expect(body).toContain("閉じるときにワークスペースとタブの自動保存を試みます。次回は最後に保存された状態で開き直します。");
  });

  it("names the tabs of a small close and counts those of a large one by workspace", async () => {
    const labels = (count: number, name: string) => Array.from({ length: count }, (_, index) => `${name} / 表示場所 ${index % 3 + 1} / タブ${index}`);
    await confirmPaneClose([idlePane()], "window", { peerWindowCount: 0, targetLabels: labels(8, "開発") });
    expect(confirmDialog.mock.calls[0][0]).toContain("開発 / 表示場所 2 / タブ7");
    await confirmPaneClose([idlePane()], "window", { peerWindowCount: 0, targetLabels: [...labels(30, "開発"), ...labels(13, "教材")] });
    const body = confirmDialog.mock.calls[1][0];
    expect(body).toContain("閉じるタブは 43 個です。\n・開発: 30 個\n・教材: 13 個");
    expect(body).not.toContain("表示場所");
    await confirmPaneClose([idlePane()], "window", { targetLabels: Array.from({ length: 12 }, (_, index) => `W${index} / 表示場所 1 / a`) });
    expect(confirmDialog.mock.calls[2][0].split("\n").at(-1)).toBe("ほか 4 個のワークスペース");
  });

  it("asks for a minimized window back only when the window itself closes", async () => {
    await confirmPaneClose([activeAgentPane()], "window", { peerWindowCount: 0 });
    await confirmPaneClose([activeAgentPane()], "pane", { closingWindow: true });
    await confirmPaneClose([activeAgentPane()], "pane");
    expect(confirmDialog.mock.calls.map(call => call[1].restoreWindow)).toEqual([true, true, undefined]);
  });

  it("says the work does not come back while another window stays open", async () => {
    await expect(confirmPaneClose([idlePane()], "window", { peerWindowCount: 2 })).resolves.toBe(true);
    const [body, options] = confirmDialog.mock.calls[0];
    expect(options.title).toBe("このウィンドウを閉じます");
    expect(body).toContain("次回の起動時に復元されません");
    expect(body).toContain("他の 2 個のウィンドウ");
  });

  it("returns false when the user cancels", async () => {
    confirmDialog.mockResolvedValue(false);
    await expect(confirmPaneClose([cohabitingAgentPane()], "pane")).resolves.toBe(false);
  });

  it("treats a dialog failure as cancel", async () => {
    confirmDialog.mockRejectedValue(new Error("dialog unavailable"));
    await expect(confirmPaneClose([cohabitingAgentPane()], "pane")).resolves.toBe(false);
  });
});

describe("confirmPaneClose with unsent reply-box input", () => {
  const note = "未送信の下書きがあります。閉じると消えます。";
  const draft = () => useComposerStore.setState({ draftBySession: { "session-t1": "half written" } });

  beforeEach(() => {
    confirmDialog.mockClear();
    confirmDialog.mockResolvedValue(false);
    mockedStore.metadata = {};
    useComposerStore.setState({ draftBySession: {}, dashboardImagesBySession: {}, mentionTokensBySession: {},
      pendingBySession: {}, paneSendsBySession: {} });
  });

  it.each(["tab", "pane"] as const)("asks before a %s close of a plain shell that holds a draft", async (scope) => {
    draft();
    await expect(confirmPaneClose([idlePane()], scope)).resolves.toBe(false);
    expect(confirmDialog).toHaveBeenCalledOnce();
    expect(confirmDialog.mock.calls[0][0]).toContain(note);
  });

  it("ignores blank text and drafts of tabs that stay", async () => {
    useComposerStore.setState({ draftBySession: { "session-t1": "  \n", "session-other": "kept" } });
    await expect(confirmPaneClose([idlePane()], "pane")).resolves.toBe(true);
    expect(confirmDialog).not.toHaveBeenCalled();
  });

  it.each([
    ["image", { dashboardImagesBySession: { "session-t1": [{} as File] } }],
    ["send in flight", { pendingBySession: { "session-t1": { owner: Symbol(), mode: true as const } } }],
  ])("counts an unsent %s", async (_name, state) => {
    useComposerStore.setState(state);
    await expect(confirmPaneClose([idlePane()], "pane")).resolves.toBe(false);
    expect(confirmDialog.mock.calls[0][0]).toContain(note);
  });

  it.each(["workspace", "window"] as const)("names the draft in the one %s question", async (scope) => {
    draft();
    await confirmPaneClose([idlePane()], scope, { workspaceName: "開発" });
    expect(confirmDialog).toHaveBeenCalledOnce();
    expect(confirmDialog.mock.calls[0][0]).toContain(note);
  });

  it("names the draft beside a running agent, and leaves it out when there is none", async () => {
    await confirmPaneClose([activeAgentPane()], "tab");
    expect(confirmDialog.mock.calls[0][0]).not.toContain(note);
    useComposerStore.setState({ draftBySession: { "session-t2": "half written" } });
    await confirmPaneClose([activeAgentPane()], "tab");
    expect(confirmDialog.mock.calls[1][0]).toContain("稼働中です");
    expect(confirmDialog.mock.calls[1][0]).toContain(note);
  });

  it("does not ask a second time when the caller's question already named the draft", async () => {
    draft();
    await expect(confirmPaneClose([idlePane()], "tab", { draftsAccepted: true })).resolves.toBe(true);
    expect(confirmDialog).not.toHaveBeenCalled();
  });

  it("counts the dashboard inbox only when the whole window goes", async () => {
    useComposerStore.setState({ draftBySession: { [DASHBOARD_INBOX_COLUMN_ID]: "for later" } });
    await expect(confirmPaneClose([idlePane()], "pane")).resolves.toBe(true);
    await confirmPaneClose([idlePane()], "pane", { closingWindow: true });
    expect(confirmDialog).toHaveBeenCalledOnce();
    expect(confirmDialog.mock.calls[0][0]).toContain(note);
  });
});
