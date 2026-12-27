import { beforeEach, describe, expect, it, vi } from "vitest";
import { sampleSeat } from "../helpers/sampleSeat";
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
const { useSessionAttentionStore } = await import("../../src/stores/sessionAttentionStore");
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

  it.each(["pane", "tab"] as const)("does not start asking about an idle %s to show the list", async scope => {
    mockedStore.metadata = { "session-t2": { processIsShell: true } };
    await expect(confirmPaneClose([activeAgentPane()], scope)).resolves.toBe(true);
    expect(confirmDialog).not.toHaveBeenCalled();
  });

  it("asks before closing a pane whose active tab is an agent", async () => {
    await expect(confirmPaneClose([activeAgentPane()], "pane")).resolves.toBe(true);
    expect(confirmDialog).toHaveBeenCalledOnce();
  });

  it.each([
    ["ended", "返答終了"], ["idle", "待機"], ["working", "作業中"],
  ] as const)("asks once with the heading state for a one-tab %s pane", async (kind, label) => {
    const { seatBySession } = useSessionAttentionStore.getState();
    useSessionAttentionStore.setState({ seatBySession: { "session-t2": sampleSeat(kind) } });
    try {
      await expect(confirmPaneClose([activeAgentPane()], "pane")).resolves.toBe(true);
      expect(confirmDialog).toHaveBeenCalledOnce();
      const message = confirmDialog.mock.calls[0][0];
      expect(message).toContain(label);
      expect(message).not.toMatch(/まとめて|実行中|稼働中/);
    } finally {
      useSessionAttentionStore.setState({ seatBySession });
    }
  });

  it("shows the individual states when closing finished and working conversations together", async () => {
    const pane = cohabitingAgentPane();
    pane.tabs[0] = { ...pane.tabs[0], agentKind: "claude", label: "原稿の点検" };
    const { seatBySession } = useSessionAttentionStore.getState();
    useSessionAttentionStore.setState({ seatBySession: {
      "session-t1": sampleSeat("ended"), "session-t2": sampleSeat("working"),
    } });
    try {
      await confirmPaneClose([pane], "pane");
      const [message, options] = confirmDialog.mock.calls[0];
      expect(message).not.toContain("実行中");
      expect(options.closingTabs).toEqual([
        "原稿の点検（Claude Code） · 返答終了", "codex（Codex） · 作業中",
      ]);
    } finally {
      useSessionAttentionStore.setState({ seatBySession });
    }
  });

  it("uses the agent wording for a cohabiting live agent tab", async () => {
    await expect(confirmPaneClose([cohabitingAgentPane()], "pane")).resolves.toBe(true);
    expect(confirmDialog).toHaveBeenCalledOnce();
    expect(confirmDialog.mock.calls[0][0]).toBe("エージェントのタブが 1 個あります。対象のタブをまとめて閉じますか？");
    expect(confirmDialog.mock.calls[0][1]).toMatchObject({ okLabel: "終了", cancelLabel: "キャンセル" });
    expect(confirmDialog.mock.calls[0][1].title).toBe("この場所のタブ 2 個を閉じます");
  });

  it("counts all background tabs, including idle tabs, rather than only live agents", async () => {
    const pane = cohabitingAgentPane();
    pane.tabs.push(
      { id: "t3", sessionId: "session-t3", agentId: "shell", label: "idle-1" },
      { id: "t4", sessionId: "session-t4", agentId: "shell", label: "idle-2" },
    );
    await expect(confirmPaneClose([pane], "pane", { targetKind: "pane" })).resolves.toBe(true);
    expect(confirmDialog.mock.calls[0][1].title).toBe("この場所のタブ 4 個を閉じます");
    expect(confirmDialog.mock.calls[0][1].closingTabs).toEqual(["shell", "codex（Codex）", "idle-1", "idle-2"]);
    expect(confirmDialog.mock.calls[0][0]).toBe("エージェントのタブが 1 個あります。対象のタブをまとめて閉じますか？");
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
    expect(confirmDialog.mock.calls[0][0]).toBe("エージェントのタブが 1 個あります。対象のタブをまとめて閉じますか？");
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
    expect(confirmDialog.mock.calls[0][0]).not.toContain("まとめて");
  });

  it("counts a silent command as running even when its shell seat is idle", async () => {
    const { seatBySession } = useSessionAttentionStore.getState();
    mockedStore.metadata = { "session-t1": { processIsShell: false } };
    useSessionAttentionStore.setState({ seatBySession: {
      "session-t1": sampleSeat("idle"), "session-t2": sampleSeat("idle"),
    } });
    try {
      await confirmPaneClose([idlePane()], "tab");
      expect(confirmDialog.mock.calls[0][0]).toContain("稼働中です");
      for (const scope of ["pane", "workspace", "window"] as const) {
        await confirmPaneClose([idlePane()], scope);
        expect(confirmDialog.mock.lastCall![0]).toContain("稼働中のタブが 1 個");
        await confirmPaneClose([cohabitingAgentPane()], scope);
        const [body, options] = confirmDialog.mock.lastCall!;
        expect(body).toContain("閉じるタブ 2 個のうち、稼働中のタブが 1 個");
        expect(options.closingTabs).toEqual(["shell · 稼働中", "codex（Codex） · 待機"]);
      }
    } finally {
      useSessionAttentionStore.setState({ seatBySession });
    }
  });

  // A workspace close has always been confirmed. Reusing the pane rule here
  // would silently drop that prompt whenever no tab happened to look busy.
  it("asks before a workspace close even when no tab looks busy", async () => {
    await expect(confirmPaneClose([idlePane()], "workspace", { workspaceName: "開発" })).resolves.toBe(true);
    expect(confirmDialog).toHaveBeenCalledOnce();
    const [body, options] = confirmDialog.mock.calls[0];
    expect(body).toContain("開発");
    expect(options.title).toBe("このワークスペースを閉じます");
    expect(options.closingTabs).toEqual(["shell"]);
  });

  it("lists even a completely idle workspace, keeping same-name conversations distinct", async () => {
    const first = idlePane();
    first.tabs[0] = { ...first.tabs[0], label: "作業", agentKind: "claude" };
    const second = activeAgentPane();
    second.tabs[0].label = "作業";
    mockedStore.metadata = { "session-t1": { processIsShell: true }, "session-t2": { processIsShell: true } };
    await confirmPaneClose([first, second], "workspace", { workspaceName: "一覧" });
    const [message, options] = confirmDialog.mock.calls[0];
    expect(message).not.toContain("稼働中");
    expect(options.closingTabs).toEqual(["作業（Claude Code）", "作業（Codex）"]);
  });

  // Only the last window reopens automatically.
  it("says the work comes back when the window being closed is the last one", async () => {
    await expect(confirmPaneClose([idlePane()], "window", { peerWindowCount: 0 })).resolves.toBe(true);
    const [body, options] = confirmDialog.mock.calls[0];
    expect(options.title).toBe("mycmux を終了します");
    expect(body).toContain("閉じるときにワークスペースとタブの自動保存を試みます。次回は最後に保存された状態で開き直します。");
  });

  it.each([8, 9, 45])("keeps all %i trial labels without listing regular tabs twice", async count => {
    const pane = activeAgentPane();
    pane.tabs[0].label = "作業";
    const targetLabels = ["開発 / 表示場所 1 / 作業（Codex）", ...Array.from({ length: count - 1 },
      (_, index) => `W${index} / 表示場所 1 / Grok の会話 1`)];
    await confirmPaneClose([pane], "window", { peerWindowCount: 1, targetLabels });
    const [message, options] = confirmDialog.mock.calls[0];
    expect(message).toContain("稼働中のタブが 1 個あります");
    expect(message).not.toContain("作業");
    expect(options.closingTabs).toEqual(targetLabels);
  });

  it("counts the trial conversations in the same pane as the ordinary tab", async () => {
    const targetLabels = ["作業（Codex）", "Grok の会話 1", "Grok の会話 2"];
    const pane = activeAgentPane();
    pane.tabs[0].label = "作業";
    await confirmPaneClose([pane], "pane", { targetLabels });
    const [, options] = confirmDialog.mock.calls[0];
    expect(options.title).toContain("3 個を閉じます");
    expect(options.closingTabs).toEqual(targetLabels);
  });

  it.each(["window", "workspace"] as const)("distinguishes all ten tabs from the eight running in the %s", async scope => {
    const pane = activeAgentPane();
    pane.tabs = Array.from({ length: 9 }, (_, i) => ({
      ...pane.tabs[0], id: `t-${i}`, sessionId: `agent-${i}`, label: `会話${i}`,
    }));
    pane.activeTabId = pane.tabs[0].id;
    pane.sessionId = pane.tabs[0].sessionId;
    mockedStore.metadata = { "agent-8": { processIsShell: true } };
    await confirmPaneClose([pane, idlePane()], scope);
    const [message, options] = confirmDialog.mock.calls[0];
    expect(message).toContain("閉じるタブ 10 個のうち、稼働中のタブが 8 個あります");
    expect(options.closingTabs).toEqual([
      ...Array.from({ length: 8 }, (_, i) => `会話${i}（Codex） · 稼働中`),
      "会話8（Codex）", "shell",
    ]);
  });

  it("shows all 45 tabs in a normal window without counting the other window's tabs", async () => {
    const panes = [idlePane(), activeAgentPane()];
    for (const [index, pane] of panes.entries()) {
      pane.tabs = Array.from({ length: index === 0 ? 30 : 15 }, (_, tab) => ({
        id: `${index}-${tab}`, sessionId: `s-${index}-${tab}`, agentId: "shell",
        label: `仕事${index}-${tab}`, agentKind: "grok" as const,
      }));
      pane.activeTabId = pane.tabs[0].id;
      pane.sessionId = pane.tabs[0].sessionId;
    }
    await confirmPaneClose(panes, "window", { peerWindowCount: 1 });
    const [message, options] = confirmDialog.mock.calls[0];
    expect(message).toContain("他の 1 個のウィンドウ");
    expect(options.closingTabs).toEqual(panes.flatMap(pane => pane.tabs.map(tab => tab.label + "（Grok）")));
  });

  it("asks for a minimized window back only when the window itself closes", async () => {
    await confirmPaneClose([activeAgentPane()], "window", { peerWindowCount: 0 });
    await confirmPaneClose([activeAgentPane()], "pane", { closingWindow: true });
    await confirmPaneClose([activeAgentPane()], "pane");
    expect(confirmDialog.mock.calls.map(call => call[1].restoreWindow)).toEqual([true, true, undefined]);
  });

  it("distinguishes an optional restore from automatic reopening while another window stays open", async () => {
    await expect(confirmPaneClose([idlePane()], "window", { peerWindowCount: 2 })).resolves.toBe(true);
    const [body, options] = confirmDialog.mock.calls[0];
    expect(options.title).toBe("このウィンドウを閉じます");
    expect(body).not.toContain("復元されません");
    expect(body).toContain("次回、自動では開きません");
    expect(body).toContain("「戻す」が出る場合があります");
    expect(body).toContain("他の 2 個のウィンドウ");
  });

  it("mentions the restore choice when closing six conversations in a second window", async () => {
    const pane = activeAgentPane();
    const [first] = pane.tabs;
    for (let index = 1; index < 6; index++) {
      pane.tabs.push({ ...first, id: `extra-${index}`, sessionId: `extra-session-${index}` });
    }
    await confirmPaneClose([pane], "window", { peerWindowCount: 1 });
    const [body, options] = confirmDialog.mock.calls[0];
    expect(options.closingTabs).toHaveLength(6);
    expect(body).toContain("「戻す」が出る場合があります");
    expect(body).not.toContain("復元されません");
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
