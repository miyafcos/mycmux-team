// @vitest-environment jsdom
// The tab sweep offers names from the naming AI, not from the judge.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SweepReport, SweepTab } from "../../src/components/layout/tabSweep";
import type { NameIdeaTarget } from "../../src/lib/autoNameAiRunner";

const mocks = vi.hoisted(() => ({ scan: vi.fn(), apply: vi.fn(), invoke: vi.fn(), suggest: vi.fn() }));
vi.mock("../../src/components/layout/tabSweep", async (original) => ({
  ...await original<typeof import("../../src/components/layout/tabSweep")>(),
  scanTabs: mocks.scan,
  applySweep: mocks.apply,
}));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...await original<typeof import("@tauri-apps/api/core")>(), invoke: mocks.invoke,
}));
vi.mock("../../src/lib/autoNameAiRunner", () => ({ suggestTabNames: mocks.suggest }));
vi.mock("../../src/components/layout/PaneLeftoverProcesses", () => ({ PaneLeftoverProcesses: () => null }));

import { TabSweepPanel } from "../../src/components/layout/TabSweepPanel";
import { TabSweepButton } from "../../src/components/layout/TabSweepButton";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { __resetToastStoreForTests } from "../../src/stores/toastStore";
import { useAiSettingsStore } from "../../src/stores/aiSettingsStore";

let root: Root;
let host: HTMLDivElement;
const target = { key: "conversation", ownerWindow: "main", sessionId: "pty" };
const answer = '[{"id":"bare","verdict":"done_waiting","reason":"待機中","label":"判定の案"}]';
type Found = (tabId: string, label: string, target: NameIdeaTarget) => void;
const item: SweepTab = {
  nameKey: target.key, ownerWindow: target.ownerWindow,
  id: "bare", sessionId: "pty", workspaceId: "workspace", workspaceName: "試験",
  paneId: "pane", category: "CANDIDATE", lockReasons: [],
  unnamed: true, tail: ["完了しました", "❯"], processStatusReason: null, lastOutputAt: 1,
};
const report: SweepReport = { scannedAt: 600_001, tabs: [item], candidates: [item], dead: [], locked: [], unnamed: [item] };

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.scan.mockResolvedValue(report);
  mocks.apply.mockResolvedValue({ closed: 0, renamed: 1, skipped: [], errors: [] });
  mocks.invoke.mockImplementation(async (command: string) => command === "run_tab_sweep_judge" ? answer : []);
  mocks.suggest.mockImplementation(async (_ids: string[], found: Found) => {
    found("bare", "国語の動画直し · ひかりスタ", target);
  });
  useSettingsStore.setState({ autoSweepCloseWithoutConfirmation: false });
  useAiSettingsStore.setState({ aiEnabled: true, tabNamingAiEnabled: null, aiFeatureSets: {}, codexModels: [] });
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

const panel = () => document.getElementById("tab-sweep-panel")!;
const button = (text: string) =>
  [...panel().querySelectorAll<HTMLButtonElement>("button")].find((candidate) => candidate.textContent === text)!;
const press = (text: string) => act(async () => { button(text).click(); });
const judge = async () => {
  await act(async () => root.render(<TabSweepPanel open visible onClose={() => {}} />));
  await press("AIで完了候補を選ぶ");
};

const openReview = async () => {
  await act(async () => root.render(<TabSweepButton />));
  await act(async () => host.querySelector<HTMLButtonElement>("[aria-label='タブ掃除']")!.click());
};
const holdJudge = () => {
  let reply!: (value: string) => void;
  mocks.invoke.mockImplementation(async (command: string) => command === "run_tab_sweep_judge"
    ? new Promise<string>((resolve) => { reply = resolve; }) : []);
  return () => act(async () => reply(answer));
};
const withChild = () => {
  const child: SweepTab = {
    ...item, id: "child", sessionId: "child-pty",
    finishedChild: { parentName: null, parentBusy: false, humanSent: "not_sent" },
  };
  const tabs = [item, child];
  mocks.scan.mockResolvedValue({ ...report, tabs, candidates: tabs, unnamed: tabs });
};

describe("name suggestions on the tab sweep", () => {
  it("shows both destinations before judging only when names will also be suggested", async () => {
    const sweep = { provider: "codex", model: "gpt-6.1-terra", effort: "low" };
    const naming = { provider: "claude-code", model: "opus", effort: "low" };
    const sets = { tab_sweep: sweep, tab_naming: naming };
    useAiSettingsStore.setState({ aiFeatureSets: sets });
    await act(async () => root.render(<TabSweepPanel open visible onClose={() => {}} />));
    const notes = panel().querySelector("[data-sweep-notes]")!;
    const sent = () => notes.firstElementChild!.textContent!;
    expect(notes.children).toHaveLength(2);
    expect(sent()).toContain("Codex (gpt-6.1-terra)");
    expect(sent()).toContain("Claude Code (opus)");
    expect(sent()).toContain("頼んだ文");
    expect(button("AIで完了候補を選ぶ").title).toContain("Markdown");
    const reply = holdJudge();
    await press("AIで完了候補を選ぶ");
    await act(async () => useAiSettingsStore.setState({ aiFeatureSets: { ...sets, tab_naming: sweep } }));
    await reply();
    expect(mocks.suggest).not.toHaveBeenCalled();
    expect(sent().match(/Codex/g)).toHaveLength(1);
    expect(sent()).toContain("頼んだ文");
    await act(async () => useAiSettingsStore.setState({ aiFeatureSets: sets, tabNamingAiEnabled: false }));
    expect(sent()).not.toContain("Claude Code");
    expect(button("名前の提案").title).toContain("Claude Code (opus)");
    const named = { ...item, unnamed: false, label: "作業の確認" };
    mocks.scan.mockResolvedValue({ ...report, tabs: [named], candidates: [named], unnamed: [] });
    await act(async () => useAiSettingsStore.setState({ tabNamingAiEnabled: true }));
    await press("再確認");
    expect(sent()).not.toContain("Claude Code");
    expect(button("AIで完了候補を選ぶ").title).not.toContain("名前の提案");
  });

  it("offers the naming AI's name and applies it whole", async () => {
    await judge();
    expect(mocks.suggest.mock.calls[0][0]).toEqual(["bare"]);
    expect(panel().textContent).toContain("タブ名の案: 国語の動画直し · ひかりスタ");
    expect(panel().textContent).not.toContain("判定の案");
    // What the naming AI is sent is told on the button, so the panel stays short.
    expect(button("名前の提案").title).toContain("名前の案は、頼んだ文などを");
    expect(panel().textContent).not.toContain("名前の案は、頼んだ文などを");
    await press("この名前にする");
    expect(mocks.apply).toHaveBeenCalledWith(
      { renames: [{ id: "bare", label: "国語の動画直し · ひかりスタ", whole: true, target }] });
  });

  it("offers the name after a regular sweep opens its confirmation screen", async () => {
    await openReview();
    expect(panel().textContent).toContain("終了候補の確認");
    expect(panel().textContent).toContain("タブ名の案: 国語の動画直し · ひかりスタ");
    expect(mocks.suggest).toHaveBeenCalledTimes(1);
    expect(mocks.suggest.mock.calls[0][0]).toEqual(["bare"]);
    expect(mocks.apply).not.toHaveBeenCalled();

    const named: SweepTab = { ...item, label: "国語の動画直し · ひかりスタ", labelSource: "user", unnamed: false };
    mocks.scan.mockResolvedValue({ ...report, tabs: [named], candidates: [named], unnamed: [] });
    await press("この名前にする");
    expect(panel().textContent).not.toContain("この名前にする");
    expect(panel().textContent).toContain("待機中");
    expect(panel().textContent).toContain("確認して1件を閉じる");
  });

  it("offers just the unnamed candidate when the review opens before the verdict", async () => {
    withChild();
    const reply = holdJudge();
    await openReview();
    expect(panel().textContent).toContain("AIで判定中");
    expect(mocks.suggest).not.toHaveBeenCalled();
    await reply();
    expect(mocks.suggest).toHaveBeenCalledTimes(1);
    expect(mocks.suggest.mock.calls[0][0]).toEqual(["bare"]);
    expect(panel().textContent).toContain("タブ名の案: 国語の動画直し · ひかりスタ");
  });

  it.each([false, true])("keeps the naming request across a Codex family refresh (late verdict=%s)", async late => {
    const model = "gpt-6.4-astra";
    const naming = { provider: "codex", family: "astra", model: "gpt-6.3-astra", effort: "low" };
    useAiSettingsStore.setState({ aiFeatureSets: { tab_naming: naming } });
    if (late) withChild();
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "codex_model_choices") return [{ value: model, label: "Astra" }];
      if (command !== "run_tab_sweep_judge") return [];
      if (late) await wait;
      return answer;
    });
    mocks.suggest.mockImplementationOnce(async (_ids: string[], found: Found, wanted: () => boolean) => {
      await wait;
      if (wanted()) found("bare", "国語の動画直し", target);
    });

    await openReview();
    expect(useAiSettingsStore.getState().codexModels[0].value).toBe(model);
    expect(mocks.suggest).toHaveBeenCalledTimes(late ? 0 : 1);
    await act(async () => release());
    expect(mocks.suggest).toHaveBeenCalledTimes(1);
    expect(button("名前の提案").title).toContain(model);
    expect(panel().textContent).toContain("タブ名の案: 国語の動画直し");
  });

  it.each([false, true])("keeps the explanation for no usable name (late verdict=%s)", async late => {
    if (late) withChild();
    const reply = late ? holdJudge() : null;
    mocks.suggest.mockResolvedValueOnce(true);
    await openReview();
    if (reply) {
      await press("名前の提案");
      await reply();
    }
    expect(panel().textContent).toContain("待機中");
    expect(panel().textContent).toContain("名前を提案できるタブがありません");
    expect(panel().textContent).toContain("AI判定が完了しました");
    await press("名前の提案");
    expect(panel().textContent).toContain("タブ名の案: 国語の動画直し");
  });

  it.each([false, true])("keeps the finished verdict readable when naming adds nothing (asked=%s)", async asked => {
    mocks.suggest.mockResolvedValueOnce(asked);
    await openReview();
    expect(panel().textContent).toContain("AI判定が完了しました。候補と理由を確認してください");
    expect(panel().textContent!.includes("名前を提案できるタブがありません")).toBe(asked);
  });

  it.each(["verdict", "names"])("shows why the verdict failed next to what came of the names (%s first)", async first => {
    withChild();
    let fail!: (error: unknown) => void;
    let finish!: (asked: boolean) => void;
    mocks.invoke.mockImplementation(async (command: string) => command === "run_tab_sweep_judge"
      ? new Promise<string>((_, reject) => { fail = reject; }) : []);
    mocks.suggest.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }));
    await openReview();
    await press("名前の提案");
    const steps = [() => fail({ code: "timeout", detail: "timed out" }), () => finish(true)];
    for (const step of first === "verdict" ? steps : steps.reverse()) await act(async () => step());
    const shown = panel().querySelector("[role=status]")!;
    expect(shown.textContent).toBe("判定が時間切れになりました。もう一度実行してください。名前を提案できるタブがありません");
    expect(shown.getAttribute("title")).toBe(shown.textContent);
    // The next request starts over, and the failure stays.
    await press("名前の提案");
    expect(shown.textContent).toBe("判定が時間切れになりました。もう一度実行してください。名前の案を作りました");
  });

  it.each(["before", "during"])("keeps why the verdict failed when a name is taken (%s: failed first)", async when => {
    withChild();
    let fail!: () => Promise<void>;
    mocks.invoke.mockImplementation(async (command: string) => command === "run_tab_sweep_judge"
      ? new Promise<string>((_, reject) => {
        fail = () => act(async () => reject({ code: "timeout", detail: "timed out" }));
      }) : []);
    await openReview();
    await press("名前の提案");
    let renamed!: () => Promise<void>;
    mocks.apply.mockImplementationOnce(() => new Promise(resolve => {
      renamed = () => act(async () => resolve({ closed: 0, renamed: 1, skipped: [], errors: [] }));
    }));
    if (when === "before") await fail();
    await press("この名前にする");
    if (when === "during") await fail();
    await renamed();
    expect(panel().querySelector("[role=status]")!.textContent)
      .toBe("1件のタブ名を変更しました。判定が時間切れになりました。もう一度実行してください。");
  });

  it("does not point to the naming button once every tab has a name", async () => {
    let fail!: (error: unknown) => void;
    mocks.suggest.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    await act(async () => root.render(<TabSweepPanel open visible onClose={() => {}} />));
    await press("名前の提案");
    const named: SweepTab = { ...item, id: "named", label: "作業の確認", unnamed: false };
    mocks.scan.mockResolvedValue({ ...report, tabs: [named], candidates: [named], unnamed: [] });
    mocks.apply.mockResolvedValueOnce({ closed: 1, renamed: 0, skipped: [], errors: [] });
    await act(async () => panel().querySelector<HTMLInputElement>("input[type=checkbox]")!.click());
    await press("選択した1件を閉じる");
    expect(button("名前の提案")).toBeUndefined();
    await act(async () => fail({ code: "timeout", detail: "timed out" }));
    expect(panel().querySelector("[role=status]")!.textContent).toBe("1件閉じました");
  });

  it("stops and explains a switch to a different naming family before a late verdict", async () => {
    const naming = { provider: "codex", family: "astra", model: "gpt-6.3-astra", effort: "low" };
    useAiSettingsStore.setState({ aiFeatureSets: { tab_naming: naming } });
    withChild();
    const reply = holdJudge();
    await openReview();
    await act(async () => useAiSettingsStore.setState({ aiFeatureSets: { tab_naming: { ...naming, family: "sol" } } }));
    await reply();
    expect(mocks.suggest).not.toHaveBeenCalled();
    expect(panel().textContent).toContain("設定が変わったため、名前の提案を止めました");
  });

  it("does not start a suggestion for a confirmation closed before the verdict", async () => {
    withChild();
    const reply = holdJudge();
    await openReview();
    await press("×");
    await reply();
    expect(mocks.suggest).not.toHaveBeenCalled();
  });

  it("rejects the late verdict even when the user immediately reopens the manual panel", async () => {
    const reply = holdJudge();
    const render = (open: boolean): void => root.render(<TabSweepPanel open={open} visible={open} onClose={() => render(false)} />);
    await act(async () => render(true));
    await press("AIで完了候補を選ぶ");
    await press("×");
    await act(async () => render(true));
    await reply();
    expect(mocks.suggest).not.toHaveBeenCalled();
    expect(panel().textContent).not.toContain("待機中");
  });

  it("drops the previous run's late name when the judge starts again", async () => {
    let reply!: Found;
    mocks.suggest.mockImplementationOnce(async (_ids: string[], found: Found) => { reply = found; });
    await judge();
    await press("AIで再判定");
    await act(async () => reply("bare", "古い案", target));
    expect(panel().textContent).not.toContain("古い案");
    expect(panel().textContent).toContain("国語の動画直し");
  });

  it.each(["key", "ownerWindow", "sessionId"])(
    "ignores answers for a different target %o from the one listed", async (changed) => {
      mocks.suggest.mockImplementation(async (_ids: string[], found: Found) => found("bare", "別の案", { ...target, [changed]: "other" }));
      await judge();
      expect(panel().textContent).not.toContain("別の案");
      expect(panel().textContent).not.toContain("この名前にする");
    },
  );

  it("allows an explicit request with automatic naming switched off in the review", async () => {
    useAiSettingsStore.setState({ tabNamingAiEnabled: false });
    await openReview();
    expect(mocks.suggest).not.toHaveBeenCalled();
    await press("名前の提案");
    expect(mocks.suggest.mock.calls[0][4]).toBe(true);
    expect(panel().textContent).toContain("タブ名の案: 国語の動画直し · ひかりスタ");
    expect(mocks.invoke.mock.calls.filter(([command]) => command === "run_tab_sweep_judge")).toHaveLength(1);
  });

  it("keeps both paths off when AI is disabled", async () => {
    useAiSettingsStore.setState({ aiEnabled: false });
    await judge();
    await press("名前の提案");
    expect(mocks.suggest).not.toHaveBeenCalled();
    expect(button("名前の提案").title).not.toContain("名前の案は、頼んだ文などを");
  });

  it("explains how to retry after memory recovers, without blocking the judge", async () => {
    mocks.suggest.mockRejectedValueOnce({ code: "low_memory" });
    await judge();
    expect(panel().textContent).toContain("空きが戻ったら「AIで再判定」を押してください");
    expect(panel().textContent).toContain("待機中");
    await press("AIで再判定");
    expect(panel().textContent).toContain("国語の動画直し");
  });

  it("names the enabled retry button on the confirmation screen", async () => {
    mocks.suggest.mockRejectedValueOnce({ code: "low_memory" });
    await openReview();
    expect(panel().textContent).toContain("空きが戻ったら「名前の提案」を押してください");
    await press("名前の提案");
    expect(panel().textContent).toContain("国語の動画直し");
  });

  it("says why when no name could be made, and keeps the judge's answer", async () => {
    mocks.suggest.mockRejectedValue({ code: "model_unavailable" });
    await judge();
    expect(panel().textContent).toContain("設定の「タブの名前」でモデルを選び直してください");
    expect(panel().textContent).toContain("待機中");
  });
});
