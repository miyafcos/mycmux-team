// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TAB_SWEEP_OPEN_EVENT, openTabSweepInDashboard, type SweepReport, type SweepTab } from "../../src/components/layout/tabSweep";
import { useDashboardViewStore } from "../../src/stores/dashboardViewStore";

const mocks = vi.hoisted(() => ({ scan: vi.fn(), apply: vi.fn(), judge: vi.fn() }));
vi.mock("../../src/components/layout/tabSweep", async (original) => ({
  ...await original<typeof import("../../src/components/layout/tabSweep")>(),
  scanTabs: mocks.scan,
  applySweep: mocks.apply,
}));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...await original<typeof import("@tauri-apps/api/core")>(), invoke: mocks.judge,
}));
vi.mock("../../src/components/layout/PaneLeftoverProcesses", () => ({ PaneLeftoverProcesses: () => null }));

import { TabSweepButton } from "../../src/components/layout/TabSweepButton";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { useAiSettingsStore } from "../../src/stores/aiSettingsStore";
import { __resetToastStoreForTests, useToastStore } from "../../src/stores/toastStore";

let root: Root;
let host: HTMLDivElement;
const item: SweepTab = {
  id: "done", sessionId: "pty", workspaceId: "workspace", workspaceName: "試験",
  paneId: "pane", label: "作業の確認", category: "CANDIDATE", lockReasons: [],
  unnamed: false, tail: ["完了しました", "❯"], processStatusReason: null, lastOutputAt: 1,
};
const report: SweepReport = { scannedAt: 600_001, tabs: [item], candidates: [item], dead: [], locked: [], unnamed: [] };

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.scan.mockResolvedValue(report);
  mocks.apply.mockResolvedValue({ closed: 1, renamed: 0, skipped: [], errors: [] });
  mocks.judge.mockResolvedValue('[{"id":"done","verdict":"done_waiting","reason":"結果を提出して待機しています"}]');
  useSettingsStore.setState({ autoSweepCloseWithoutConfirmation: false });
  useAiSettingsStore.setState({ aiEnabled: true });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  __resetToastStoreForTests();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it.each([false, true])("Escape closes only the dashboard opened for the sweep (already open: %s)", async alreadyOpen => {
  vi.useFakeTimers();
  function Host() {
    return useDashboardViewStore(state => state.open) ? <TabSweepButton panelOnly /> : null;
  }
  try {
    useDashboardViewStore.setState({ open: alreadyOpen });
    await act(async () => root.render(<Host />));
    await act(async () => openTabSweepInDashboard());
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(document.activeElement?.closest("#tab-sweep-panel")).toBeTruthy();
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(document.getElementById("tab-sweep-panel")).toBeNull();
    expect(useDashboardViewStore.getState().open).toBe(alreadyOpen);
  } finally {
    await act(async () => useDashboardViewStore.getState().close());
    vi.useRealTimers();
  }
});

async function openReview() {
  await act(async () => root.render(<TabSweepButton />));
  await act(async () => host.querySelector<HTMLButtonElement>("[aria-label='タブ掃除']")!.click());
}

it("reports a manual close failure once, with a way to review it and undo the successful closes", async () => {
  const dead = { ...item, category: "DEAD" as const };
  const other = { ...dead, id: "other", sessionId: "other", label: "保存待ち" };
  mocks.scan.mockResolvedValueOnce({ ...report, tabs: [dead, other], candidates: [], dead: [dead, other] })
    .mockResolvedValue({ ...report, tabs: [other], candidates: [], dead: [other] });
  mocks.apply.mockResolvedValue({
    batch: "batch", closed: 1, renamed: 0, skipped: [], errors: ["trial_close_save_failed"], failed: ["保存待ち"],
    failureDetails: [{ id: "other", name: "保存待ち", reason: "保存できませんでした。「内訳」で選び直して、もう一度閉じてください" }],
  });
  await act(async () => root.render(<TabSweepButton />));
  await act(async () => { window.dispatchEvent(new Event(TAB_SWEEP_OPEN_EVENT)); });
  const panel = document.getElementById("tab-sweep-panel")!;
  const close = [...panel.querySelectorAll("button")].find(button => button.textContent === "選択した2件を閉じる")!;
  await act(async () => close.click());
  expect(panel.querySelector('[role="status"]')?.textContent).toBe("1件閉じました");
  const notices = useToastStore.getState().toasts.filter(toast => toast.message.includes("保存待ち"));
  expect(notices).toHaveLength(1);
  expect(notices[0].message).toContain("保存できませんでした");
  expect(notices[0].actions?.map(action => action.label)).toEqual(["取り消し", "内訳"]);
});

describe("automatic sweep confirmation surface", () => {
  it("reads Codex's model list again when the panel opens, so the name shown is the one that runs", async () => {
    await openReview();
    expect(mocks.judge.mock.calls.filter(([command]) => command === "codex_model_choices")).toHaveLength(1);
  });

  it("lists names, verdicts, reasons and process/restore limits before closing", async () => {
    await openReview();
    const panel = document.getElementById("tab-sweep-panel")!;
    for (const text of ["作業の確認", "done_waiting", "結果を提出して待機しています", "実行中のプログラムを止めて", "記録は残ります", "で開き直せます。動いていた処理は戻りません。"])
      expect(panel.textContent).toContain(text);
    const notes = [...panel.querySelector("[data-sweep-notes]")!.children].map(line => line.textContent!);
    expect(notes).toHaveLength(2);
    expect(notes[0]).toMatch(/^判定では、候補の名前・作業フォルダ・画面の最後の8行までを .+ に送ります。$/);
    expect(mocks.apply).not.toHaveBeenCalled();
    const confirm = [...panel.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "確認して1件を閉じる")!;
    await act(async () => confirm.click());
    expect(mocks.apply).toHaveBeenCalledTimes(1);
  });

  it("says why a tab with work still running cannot be ticked, with Grok's own row", async () => {
    const locked: SweepTab = {
      ...item, id: "busy", category: "LOCKED", lockReasons: ["background_work"], runningLine: "◎ 1 command still running",
    };
    mocks.scan.mockResolvedValue({ ...report, tabs: [item, locked], locked: [locked] });
    await openReview();
    const panel = document.getElementById("tab-sweep-panel")!;
    expect(panel.textContent).toContain("実行中の処理があります（◎ 1 command still running）");
    expect(panel.querySelector<HTMLInputElement>("input[aria-label*='閉じられません']")!.disabled).toBe(true);
  });

  it("shows the warning even if the only tab is locked and has no conversation number", async () => {
    const locked: SweepTab = {
      ...item, id: "gemini", category: "LOCKED", lockReasons: ["working"], noConversation: true,
    };
    mocks.scan.mockResolvedValue({ ...report, tabs: [locked], candidates: [], locked: [locked] });
    useSettingsStore.setState({ autoSweepCloseWithoutConfirmation: true });
    useAiSettingsStore.setState({ aiEnabled: false });
    await openReview();
    const panel = document.getElementById("tab-sweep-panel")!;
    expect(panel.textContent).toContain("会話は戻せません");
    expect(panel.querySelector<HTMLInputElement>("input[type=checkbox]")!.disabled).toBe(true);
    expect(mocks.apply).not.toHaveBeenCalled();
  });

  it("explains an unread reply alongside another reason for keeping the tab", async () => {
    const locked: SweepTab = {
      ...item, id: "error", category: "LOCKED", lockReasons: ["unread", "attention"],
    };
    mocks.scan.mockResolvedValue({ ...report, tabs: [item, locked], locked: [locked] });
    await openReview();
    const panel = document.getElementById("tab-sweep-panel")!;
    expect(panel.textContent).toContain("読んでいない返事あり");
    expect(panel.querySelector<HTMLInputElement>("input[aria-label*='読んでいない返事あり']")!.disabled).toBe(true);
  });

  it.each(["cancel", "escape", "unmount"])("%s abandons the review without closing any pane", async (route) => {
    await openReview();
    await act(async () => {
      if (route === "escape") document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      else if (route === "unmount") root.render(null);
      else [...document.getElementById("tab-sweep-panel")!.querySelectorAll<HTMLButtonElement>("button")]
        .find((button) => button.textContent === "キャンセル")!.click();
    });
    expect(mocks.apply).not.toHaveBeenCalled();
  });

  it("a late AI reply after unmount releases the runner without closing panes", async () => {
    let reply!: (output: string) => void;
    mocks.judge.mockReturnValue(new Promise((resolve) => { reply = resolve; }));
    await openReview();
    await act(async () => root.render(null));
    await act(async () => reply('[{"id":"done","verdict":"done_waiting"}]'));
    expect(mocks.apply).not.toHaveBeenCalled();
    mocks.judge.mockResolvedValue('[{"id":"done","verdict":"done_waiting"}]');
    await openReview();
    expect(document.getElementById("tab-sweep-panel")?.textContent).toContain("確認して1件を閉じる");
    expect(mocks.apply).not.toHaveBeenCalled();
  });
});

describe("finished children on the confirmation surface", () => {
  const kid = (id: string, parentBusy: boolean): SweepTab => ({
    ...item, id, sessionId: `pty-${id}`, label: `子 ${id}`,
    finishedChild: { parentName: "親の会話", parentBusy, humanSent: "not_sent" },
  });
  const tabs = [item, kid("free", false), kid("held", true)];
  const withKids: SweepReport = { ...report, tabs, candidates: tabs };
  const panel = () => document.getElementById("tab-sweep-panel")!;
  const button = (text: string) => [...panel().querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent === text)!;

  it("only warns about stopping a live child and gives no AI reason when AI is off", async () => {
    const asleep = { ...kid("asleep", false), processStatusReason: "no_live_pty_session", tail: [] };
    const running = kid("live", false);
    const mixed = [item, asleep, running];
    mocks.scan.mockResolvedValue({ ...report, tabs: mixed, candidates: mixed });
    useAiSettingsStore.setState({ aiEnabled: false });
    await openReview();
    const card = (id: string) => panel().querySelector(`input[aria-label^="子 ${id}"]`)!.parentElement!;
    expect(card("asleep").textContent).toContain("タブを閉じます。記録は残ります");
    expect(card("asleep").textContent).not.toContain("プログラムを止めて");
    expect(card("live").textContent).toContain("実行中のプログラムを止めて");
    expect(panel().textContent).not.toContain("AIが終了候補として選んでいません");
    expect(mocks.apply).not.toHaveBeenCalled();
  });

  it("lists them first, ticks every one with one press, and adds the judge's ticks later", async () => {
    let reply!: (output: string) => void;
    mocks.judge.mockImplementation((command: string) => command === "run_tab_sweep_judge"
      ? new Promise((resolve) => { reply = resolve; }) : Promise.resolve(undefined));
    mocks.scan.mockResolvedValue(withKids);
    await openReview();
    const text = panel().textContent!;
    expect(text.indexOf("終わった子")).toBeLessThan(text.indexOf("入力待ちの候補"));
    expect(text).toContain("親: 親の会話");
    expect(text).toContain("親が作業中");
    expect(button("確認して1件を閉じる")).toBeTruthy();
    await act(async () => button("まとめて選ぶ").click());
    expect(button("確認して2件を閉じる")).toBeTruthy();
    await act(async () => reply('[{"id":"done","verdict":"done_waiting"}]'));
    expect(button("確認して3件を閉じる")).toBeTruthy();
    expect(mocks.apply).not.toHaveBeenCalled();
    await act(async () => button("確認して3件を閉じる").click());
    expect(mocks.apply).toHaveBeenCalledWith(expect.objectContaining({
      manualCloseCandidateTabIds: ["free", "held"], closeCandidateTabIds: ["done"],
    }));
  });
});
